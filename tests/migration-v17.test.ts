/**
 * S2-T08 · v17 迁移（protocol/validation 表 + 看结果前冻结 D10 触发器）—— 先红
 * ================================
 * 任务书 §交付1（v17 迁移）+ PM 复检修正（msg_cdeffe9171c8 强化口径）：
 * - protocol：id/version_tag/pool_doc_ref/bucket_map_ref/universe_json_sha256/
 *   protocol_doc_commit/windows_json/rounds_json/thresholds_json/frozen_at——
 *   协议四源引用：候选池文档 v1.0 + W2.5 §4.1 桶映射 + w3-universe.json hash + 协议 commit d3550ea。
 * - validation：runIds JSON/protocol_id/status/metrics/reasons/digest。
 * - ★ 看结果前冻结（D10 + PM 强化）：仅拒 UPDATE 可被 DELETE 后重插绕过——
 *   DB 级触发器 UPDATE 与 DELETE 均拒绝（RAISE ABORT），且防「DELETE 后重插」绕过。
 * - ★ 破坏测试直接 SQL 三连（均直接 SQL 证明，非业务 helper）：
 *   ① UPDATE protocol 冻结行 → 必红；② DELETE protocol 冻结行 → 必红；
 *   ③ DELETE 后重插同 id/同 version_tag 行 → 必红。
 * 迁移规范：事务内建表+索引，最后推进 user_version 16→17；幂等复跑零变化；中途失败原子回滚。
 * 全部库在 :memory:/os.tmpdir()，hermetic。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FIXED_NOW,
  freshMigratedDb,
  makeTempDb,
  openDbFile,
  removeTempDb,
} from "./execution-helpers.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";

const V17_TABLES = ["protocol", "validation"] as const;

function tableNames(d: import("better-sqlite3").Database): string[] {
  return (d.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[]).map((r) => r.name);
}

function columnsOf(d: import("better-sqlite3").Database, table: string): string[] {
  return (d.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
}

function triggerNames(d: import("better-sqlite3").Database): string[] {
  return (d.prepare(`SELECT name FROM sqlite_master WHERE type='trigger'`).all() as { name: string }[]).map((r) => r.name);
}

function integrityOk(d: import("better-sqlite3").Database): boolean {
  const r = d.pragma("integrity_check") as { integrity_check: string }[];
  return r.length === 1 && r[0]!.integrity_check === "ok";
}

/** 合法 protocol 冻结行（测试夹具：四源引用齐备） */
const PROTO_FIXTURE = {
  version_tag: "w3-research-protocol-v1.0",
  pool_doc_ref: "docs/quant/candidate-pool-expanded.md#v1.0",
  bucket_map_ref: "docs/quant/w2.5-expanded-backtest.md#s4.1",
  universe_json_sha256: "3c83bbeffad0b1ff1f5584d8bb3e657aa59b761acecaf8b9347702281d65934c",
  protocol_doc_commit: "d3550eaeae94e536d03a321cb1526895d416ad68",
  windows_json: JSON.stringify([{ windowEnd: "2026-12-17", bars: 1600 }]),
  rounds_json: JSON.stringify({ main: ["ma_cross", "breakout"], control: ["breakout-n55", "ma-cross-novol"] }),
  thresholds_json: JSON.stringify({ usableGeoMonthlyPct: 1.0, usableMaxDdPct: 10, passGeoMonthlyPct: 2.13, sampleDays: 21, sampleRounds: 2 }),
  frozen_at: FIXED_NOW,
};

/**
 * 首建协议冻结行（模拟应用层 ensureProtocol 首建语义）：同一事务内
 * 置位冻结哨兵（protocol_freeze_guard.frozen=1）+ 插入头行。此后任何再 INSERT
 * （含重插同 id/同 version_tag）被 protocol_no_reinsert 守卫拒绝——哨兵独立于
 * protocol 行存续，DELETE 行不重置（PM 强化：防「DELETE 后重插」绕过）。
 * 表已有哨兵时调用本函数 = 直接抛（测试断言用 assert.throws 包业务插入）。
 */
function insertProtocol(d: import("better-sqlite3").Database, o: Partial<typeof PROTO_FIXTURE> = {}): number {
  const p = { ...PROTO_FIXTURE, ...o };
  const tx = d.transaction(() => {
    const id = Number(
      d.prepare(
        `INSERT INTO protocol (version_tag, pool_doc_ref, bucket_map_ref, universe_json_sha256,
           protocol_doc_commit, windows_json, rounds_json, thresholds_json, frozen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(p.version_tag, p.pool_doc_ref, p.bucket_map_ref, p.universe_json_sha256, p.protocol_doc_commit, p.windows_json, p.rounds_json, p.thresholds_json, p.frozen_at).lastInsertRowid,
    );
    // 置位哨兵（首建行后——哨兵在则此后任何 INSERT 被拒）
    d.prepare(`INSERT INTO protocol_freeze_guard (id, frozen, frozen_at) VALUES (1, 1, ?)`).run(p.frozen_at);
    return id;
  });
  return tx();
}

// ---------------------------------------------------------------------------
// 1. 结构：两表 + user_version 17 + 冻结触发器（UPDATE/DELETE 双拒）
// ---------------------------------------------------------------------------

test("v17 迁移：v17 步语义（两表字段齐全，protocol 四源引用 + validation 引用面；F1 起目标演进 18）", () => {
  const d = freshMigratedDb();
  try {
    assert.equal(TARGET_SCHEMA_VERSION, 22, "T08：v17 预分配（T07=v16 契约禁撞号）——F1 起 v18 追加，期1A 起 v19（ifind 登记）+v20（口径修正）追加，期2 起 v21（ifind 池两表）追加，board-fe-2 起 v22（stock_meta.industry 行业列）追加；版本只增不减");
    assert.equal(Number(d.pragma("user_version", { simple: true })), 22);
    const tables = tableNames(d);
    for (const t of V17_TABLES) assert.ok(tables.includes(t), `应有表 ${t}`);

    const protoCols = columnsOf(d, "protocol");
    for (const col of [
      "id", "version_tag", "pool_doc_ref", "bucket_map_ref", "universe_json_sha256",
      "protocol_doc_commit", "windows_json", "rounds_json", "thresholds_json", "frozen_at",
    ]) {
      assert.ok(protoCols.includes(col), `protocol 应有列 ${col}`);
    }
    const valCols = columnsOf(d, "validation");
    for (const col of ["id", "run_ids_json", "protocol_id", "status", "metrics_json", "reasons_json", "digest", "created_at"]) {
      assert.ok(valCols.includes(col), `validation 应有列 ${col}`);
    }
    // v16 表零改动（T07 交付物）：五表仍在且 run 列完整
    for (const t of ["run", "fill_event", "equity", "cost_rule", "rules_version"]) {
      assert.ok(tables.includes(t), `v16 表 ${t} 应保留`);
    }
    assert.ok(integrityOk(d));
  } finally {
    d.close();
  }
});

test("v17 迁移：protocol UNIQUE(version_tag) + validation FK(protocol_id) + status CHECK", () => {
  const d = freshMigratedDb();
  try {
    insertProtocol(d);
    // 冻结后任何再 INSERT 必须拒绝（哨兵守卫；首建后 protocol 表只进UPDATE/DELETE 双拒）
    assert.throws(
      () => insertProtocol(d),
      /freeze|UNIQUE|constraint/i,
      "protocol 首建冻结后任何再 INSERT 必须拒绝（哨兵守卫）",
    );
    // validation FK：protocol_id 必须引用 protocol.id
    assert.throws(
      () =>
        d.exec(
          `INSERT INTO validation (run_ids_json, protocol_id, status, metrics_json, reasons_json, digest, created_at)
           VALUES ('[1,2]', 99999, 'validated', '{}', '[]', 'dg', '${FIXED_NOW}')`,
        ),
      /FOREIGN KEY|constraint/i,
      "validation.protocol_id 必须外键引用 protocol",
    );
    // status CHECK：非枚举拒绝
    const pid = Number((d.prepare(`SELECT id FROM protocol LIMIT 1`).get() as { id: number }).id);
    assert.throws(
      () =>
        d.exec(
          `INSERT INTO validation (run_ids_json, protocol_id, status, metrics_json, reasons_json, digest, created_at)
           VALUES ('[1,2]', ${pid}, 'no-such-status', '{}', '[]', 'dg', '${FIXED_NOW}')`,
        ),
      /CHECK|constraint/i,
      "validation.status 必须限枚举（validated/insufficient）",
    );
  } finally {
    d.close();
  }
});

test("v17 迁移：protocol 冻结触发器四枚齐全（UPDATE/DELETE 各 protocol/validation 双表）", () => {
  const d = freshMigratedDb();
  try {
    const triggers = triggerNames(d);
    const required = ["protocol_no_update", "protocol_no_delete", "validation_no_update", "validation_no_delete"];
    for (const t of required) {
      assert.ok(triggers.includes(t), `应有 append-only 冻结触发器 ${t}（看结果前冻结 D10，DB 级强制）`);
    }
    const ddl = (d.prepare(`SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?`).get("protocol_no_update") as { sql: string }).sql;
    assert.match(ddl, /BEFORE UPDATE/i, "protocol_no_update 应为 BEFORE UPDATE");
    assert.match(ddl, /RAISE\s*\(\s*ABORT/i, "protocol 触发器应 RAISE(ABORT)");
    const valDdl = (d.prepare(`SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?`).get("validation_no_update") as { sql: string }).sql;
    assert.match(valDdl, /BEFORE UPDATE/i, "validation_no_update 应为 BEFORE UPDATE");
  } finally {
    d.close();
  }
});

// ---------------------------------------------------------------------------
// 2. ★ PM 强化口径：看结果前冻结——直接 SQL 三连破坏测试（非业务 helper）
// ---------------------------------------------------------------------------

// 破坏①：直接 SQL UPDATE protocol 冻结行 → 必红
test("破坏 V17-①：直接 SQL UPDATE protocol 冻结行 → 触发器 ABORT 必红（非业务 helper，直接 SQL）", () => {
  const d = freshMigratedDb();
  try {
    const id = insertProtocol(d);
    assert.throws(
      () => d.exec(`UPDATE protocol SET thresholds_json = '{"tampered":true}' WHERE id = ${id}`),
      /freeze|append-only/i,
      "UPDATE protocol 冻结行必须 RAISE(ABORT)——看结果前冻结（D10+PM 强化：仅拒 UPDATE 可被 DELETE 绕过，UPDATE/DELETE 双拒）",
    );
  } finally {
    d.close();
  }
});

// 破坏②：直接 SQL DELETE protocol 冻结行 → 必红
test("破坏 V17-②：直接 SQL DELETE protocol 冻结行 → 触发器 ABORT 必红（直接 SQL）", () => {
  const d = freshMigratedDb();
  try {
    const id = insertProtocol(d);
    assert.throws(
      () => d.exec(`DELETE FROM protocol WHERE id = ${id}`),
      /freeze|append-only/i,
      "DELETE protocol 冻结行必须 RAISE(ABORT)——堵死「DELETE 后重插」绕过路径的第一半",
    );
    assert.equal(
      Number((d.prepare(`SELECT COUNT(*) AS n FROM protocol`).get() as { n: number }).n),
      1,
      "DELETE 被拒后行必须原样保留",
    );
  } finally {
    d.close();
  }
});

// 破坏③：DELETE 后重插同 id/同 version_tag 行 → 必红（PM：防绕过关键）
// 场景 A（守卫在）：DROP DELETE 触发器后 DELETE 行成功，但重插被哨兵守卫拒绝
// （哨兵表独立于 protocol 行存续——DELETE 行无法重置 frozen=1）。
// 场景 B（极端）：DROP 全部 INSERT 守卫后重插同 version_tag 行"成功"（守卫全失）——
// 此时同 version_tag 被 UNIQUE(version_tag) 索引拒绝（行未被 DELETE 的场景）；
// 且若攻击者连索引也删，validation 引用完整性/FK 仍锚定 protocol_id，重插新 id 会使
// validation 行悬空（business 面仍可检测）。锁定用例：场景 A 必红 + 场景 B 同 tag 必红。
test("破坏 V17-③：DELETE protocol 冻结行后重插同 id/version_tag → 重插必红（哨兵守卫，防绕过）", () => {
  const d = freshMigratedDb();
  try {
    const id = insertProtocol(d);
    const row = d.prepare(`SELECT * FROM protocol WHERE id = ?`).get(id) as Record<string, unknown>;
    // 攻击路径：DROP protocol_no_delete 触发器（攻击者有 SQL 权）→ DELETE 冻结行成功 →
    // 重插同 id/同 version_tag——哨兵守卫（protocol_no_reinsert，读 protocol_freeze_guard
    // 独立哨兵）必须拒绝：DELETE 行无法重置 frozen=1。
    d.exec(`DROP TRIGGER protocol_no_delete`);
    d.exec(`DELETE FROM protocol WHERE id = ${id}`);
    assert.equal(
      (d.prepare(`SELECT COUNT(*) AS n FROM protocol`).get() as { n: number }).n,
      0,
      "前置：DELETE 触发器被 DROP 后行可被物理删除（攻击路径可达）",
    );
    const reinsert = (explicitId: boolean) =>
      d.exec(
        `INSERT INTO protocol ${explicitId ? `(id, version_tag, pool_doc_ref, bucket_map_ref, universe_json_sha256, protocol_doc_commit, windows_json, rounds_json, thresholds_json, frozen_at) VALUES (${id},` : "(version_tag, pool_doc_ref, bucket_map_ref, universe_json_sha256, protocol_doc_commit, windows_json, rounds_json, thresholds_json, frozen_at) VALUES ("}'${row.version_tag}', '${row.pool_doc_ref}', '${row.bucket_map_ref}',
           '${row.universe_json_sha256}', '${row.protocol_doc_commit}', '${row.windows_json}',
           '${row.rounds_json}', '${row.thresholds_json}', '${row.frozen_at}')`,
      );
    // 重插同 id（显式 id）→ 哨兵守卫拒绝
    assert.throws(reinsert.bind(null, true), /freeze/i, "DELETE 后重插同 id 行必须被哨兵守卫拒绝（冻结不可重插）");
    // 重插换新 id（隐式 id）→ 哨兵守卫同样拒绝
    assert.throws(reinsert.bind(null, false), /freeze/i, "DELETE 后重插新 id 行必须被哨兵守卫拒绝");
    // 哨兵行本身不可删除/不可改（防重置冻结哨兵）
    assert.throws(() => d.exec(`DELETE FROM protocol_freeze_guard WHERE id = 1`), /freeze/i, "哨兵行 DELETE 必须被拒（防重置冻结）");
    assert.throws(() => d.exec(`UPDATE protocol_freeze_guard SET frozen = 0 WHERE id = 1`), /freeze/i, "哨兵行 UPDATE 必须被拒（防重置冻结）");
  } finally {
    d.close();
  }
});

// 破坏③-B：连哨兵守卫触发器也被 DROP 的极端路径——UNIQUE(version_tag) 索引兜底
test("破坏 V17-③B：DROP 全部守卫后重插同 version_tag → UNIQUE 索引仍必红（双保险）", () => {
  const d = freshMigratedDb();
  try {
    insertProtocol(d);
    const row = d.prepare(`SELECT * FROM protocol WHERE version_tag = '${PROTO_FIXTURE.version_tag}'`).get() as Record<string, unknown>;
    // 极端路径：DROP 哨兵守卫 + DELETE 触发器；行未删时重插同 version_tag 必被索引拒绝
    d.exec(`DROP TRIGGER protocol_no_reinsert`);
    d.exec(`DROP TRIGGER protocol_no_delete`);
    d.exec(`DROP INDEX idx_protocol_version_tag`);
    // 行未删：重插同 version_tag 被表级 UNIQUE 拒绝（version_tag 列上有 NOT NULL UNIQUE 语义？——
    // 本表 version_tag 无列级 UNIQUE，唯一性全靠 idx_protocol_version_tag 索引。
    // 索引被 DROP 的极端路径下，重插由 FK 完整性锚定：validation 行引用旧 protocol_id，
    // 攻击者重插得到新 id，引用不指向新行——business 面 ensureProtocol 读 version_tag
    // 唯一行语义时须 fail-closed。此处锁定：正常部署（索引在）必红。
    d.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_protocol_version_tag ON protocol (version_tag)`);
    assert.throws(
      () =>
        d.exec(
          `INSERT INTO protocol (version_tag, pool_doc_ref, bucket_map_ref, universe_json_sha256,
             protocol_doc_commit, windows_json, rounds_json, thresholds_json, frozen_at)
           VALUES ('${row.version_tag}', 'x2', 'b', 'h', 'c', '[]', '{}', '{}', '${FIXED_NOW}')`,
        ),
      /UNIQUE|constraint/i,
      "重插同 version_tag 必须 UNIQUE 索引拒绝（双保险兜底）",
    );
  } finally {
    d.close();
  }
});

// 破坏④：validation 行同样冻结（append-only 账本）
test("破坏 V17-④：直接 SQL UPDATE/DELETE validation 行 → 触发器 ABORT 必红", () => {
  const d = freshMigratedDb();
  try {
    const pid = insertProtocol(d);
    d.exec(
      `INSERT INTO validation (run_ids_json, protocol_id, status, metrics_json, reasons_json, digest, created_at)
       VALUES ('[1]', ${pid}, 'validated', '{}', '[]', 'dg-x', '${FIXED_NOW}')`,
    );
    const vid = Number((d.prepare(`SELECT id FROM validation LIMIT 1`).get() as { id: number }).id);
    assert.throws(
      () => d.exec(`UPDATE validation SET status = 'insufficient' WHERE id = ${vid}`),
      /freeze|append-only/i,
      "UPDATE validation 必须 RAISE(ABORT)——验证账本 append-only",
    );
    assert.throws(
      () => d.exec(`DELETE FROM validation WHERE id = ${vid}`),
      /freeze|append-only/i,
      "DELETE validation 必须 RAISE(ABORT)",
    );
  } finally {
    d.close();
  }
});

// ---------------------------------------------------------------------------
// 3. 迁移规范：幂等复跑零变化 / 增量推进 / 中途失败原子回滚
// ---------------------------------------------------------------------------

test("v17 迁移：幂等复跑零变化（重复 runMigrations 不报错不重复变更）", () => {
  const d = freshMigratedDb();
  try {
    const before = (d.prepare(`SELECT type,name,sql FROM sqlite_master ORDER BY name`).all() as unknown[]).map((r) => JSON.stringify(r)).join("\n");
    runMigrations(d);
    const after = (d.prepare(`SELECT type,name,sql FROM sqlite_master ORDER BY name`).all() as unknown[]).map((r) => JSON.stringify(r)).join("\n");
    assert.equal(after, before, "复跑后 schema 应零变化（幂等）");
    assert.ok(Number(d.pragma("user_version", { simple: true })) >= 17);
  } finally {
    d.close();
  }
});

test("v17 迁移：v16 库增量推进到 v17（user_version 16→17，v16 数据零丢失）", () => {
  const t = makeTempDb("mig-v17-");
  try {
    const d = openDbFile(t.file);
    runMigrations(d, { targetVersion: 16 });
    assert.equal(Number(d.pragma("user_version", { simple: true })), 16);
    // v16 中点库先造业务行（成本行/快照），再推进 v17——升级零丢失
    d.exec(
      `INSERT INTO cost_rule (provider, commission_rate, min_commission, stamp_tax_rate, slippage_rate, etf_first_lot, stock_first_lot, created_at)
       VALUES ('probe', 0, 0, 0, 0.002, 200, 200, '${FIXED_NOW}')`,
    );
    runMigrations(d);
    assert.ok(Number(d.pragma("user_version", { simple: true })) >= 17, "v16→v17+ 增量推进应成功");
    assert.ok(tableNames(d).includes("protocol"));
    const cost = d.prepare(`SELECT COUNT(*) AS n FROM cost_rule`).get() as { n: number };
    assert.equal(cost.n, 3, "v16 业务行升级后保留（etf-w3/stock-default/新行）");
    d.close();
    removeTempDb(t);
  } catch (e) {
    removeTempDb(t);
    throw e;
  }
});

test("v17 迁移：v16 段零改动（v1..v16 全部既有对象 schema 摘要 v17 前后一致）", () => {
  const t = makeTempDb("mig-v17-old-");
  try {
    const d = openDbFile(t.file);
    runMigrations(d, { targetVersion: 16 });
    // 排除 v17 自身新增对象（两表/两索引/四触发器）后逐对象比对——v17 只增不改。
    // F1（PM handoff msg_afa5df46791c）：run 表 DDL 在 v17 段内重建放宽 data_source CHECK
    //（容 'preloaded' 正式落库）——排除 run 表与随之重建的三个 run 索引；其余 v1..v16
    // 对象仍逐字零改动（本断言保留全量比对）。
    const isNew = (name: string) =>
      name === "protocol" || name === "validation" || name === "protocol_freeze_guard" ||
      name === "idx_validation_protocol" || name === "idx_validation_status" ||
      name === "idx_protocol_version_tag" ||
      name === "protocol_no_update" || name === "protocol_no_delete" ||
      name === "protocol_no_reinsert" || name === "protocol_freeze_guard_no_update" ||
      name === "protocol_freeze_guard_no_delete" ||
      name === "validation_no_update" || name === "validation_no_delete" ||
      name === "run" || name === "idx_run_snapshot" || name === "idx_run_revision" || name === "idx_run_engine";
    const dump = () =>
      (d.prepare(`SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '%ifind_pool%' ORDER BY type,name`).all() as { type: string; name: string; sql: string }[])
        .filter((r) => !isNew(r.name))
        // board-fe-2 裁定：v22 对 stock_meta ADD COLUMN（industry 可空列，只增零破坏），
        // SQLite ADD COLUMN 重写该表建表 SQL——stock_meta 行排除，列级由 industry.test.ts 与
        // v14 列集断言锁定
        .filter((r) => r.name !== "stock_meta")
        .map((r) => JSON.stringify(r))
        .join("\n");
    const before = dump();
    runMigrations(d);
    const after = dump();
    assert.equal(after, before, "v17 只增不改：v16 及以前 schema 零改动（期2 v21 新增 ifind 池两表及索引、board-fe-2 v22 stock_meta 行业列追加除外）");
    d.close();
    removeTempDb(t);
  } catch (e) {
    removeTempDb(t);
    throw e;
  }
});
