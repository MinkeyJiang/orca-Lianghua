/**
 * T05-A · v11 来源注册与修订链（存储层）
 * ================================
 * 失败测试先行：本文件在 v11 实现前应红（无 source_registry/raw_revision/... 表、
 * user_version 仍为 10），实现后全绿。全部库文件在 os.tmpdir() 下，hermetic。
 *
 * 先红证据：scratch/evidence/t05a-red-index.md + t05a-red-*.log（S0 固化要求）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  EXPECTED_LEGACY_REGISTRY,
  FIXED_NOW,
  OLD_TABLES,
  REQUIRED_COLUMNS,
  REQUIRED_INDEXES,
  V11_TABLES,
  buildV10,
  columnsOf,
  foreignKeyViolations,
  fullState,
  indexNames,
  integrityOk,
  makeTempDb,
  migrateFull,
  oldSchemaRows,
  oldTableRows,
  openDbFile,
  removeTempDb,
  schemaRows,
  seedV10Fixture,
  stateDigest,
  tableCount,
  uniqueIndexColumns,
} from "./migration-v11-helpers.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";

const NOW = FIXED_NOW;

function withTemp<T>(prefix: string, fn: (t: { dir: string; file: string }) => T): T {
  const t = makeTempDb(prefix);
  try {
    return fn(t);
  } finally {
    removeTempDb(t);
  }
}

/** 插入一条可用 source_registry 行，返回 id */
function insertSource(d: Database.Database, provider = "test-src", domain = "quote"): number {
  const info = d
    .prepare(
      `INSERT INTO source_registry
         (provider, upstream_family, domain, adapter_version, unit_mapping, timezone, purpose, status, created_at, updated_at)
       VALUES (?, 'test-family', ?, 'v1', '{}', 'Asia/Shanghai', 'explore', 'active', ?, ?)`,
    )
    .run(provider, domain, NOW, NOW);
  return Number(info.lastInsertRowid);
}

/** 插入一条 raw_revision 行，返回 id */
function insertRaw(d: Database.Database, sourceId: number, instrumentId = "SH600519"): number {
  const info = d
    .prepare(
      `INSERT INTO raw_revision
         (source_id, instrument_id, domain, event_at, ingested_at, payload)
       VALUES (?, ?, 'daily-kline', '2026-12-18T15:00:00+08:00', ?, ?)`,
    )
    .run(sourceId, instrumentId, NOW, JSON.stringify({ close: 1700 }));
  return Number(info.lastInsertRowid);
}

// ---------------------------------------------------------------------------
// 1. 结构：五表 / 字段 / 索引 / 唯一约束 / 外键 / CHECK
// ---------------------------------------------------------------------------

test("v11 迁移：目标版本 11，五张新表字段/索引/唯一约束/外键/CHECK 齐全", () => {
  withTemp("mig-v11-schema-", ({ file }) => {
    const d = openDbFile(file);
    runMigrations(d);

assert.ok(TARGET_SCHEMA_VERSION >= 13, "T05-C→T06-A：TARGET_SCHEMA_VERSION 历次演进 11→12（v12 修订链）→13（T06-A 快照/事件账）；版本号只增不减");
  assert.ok(TARGET_SCHEMA_VERSION >= 16, "T05-C→T06-A→T10：TARGET_SCHEMA_VERSION 历次演进 11→12（v12 修订链）→13（T06-A 快照/事件账）→14（T10 跟踪批次引用）；版本号只增不减，16=S2-T07 统一撮合引擎五表（run/fill_event/equity/cost_rule/rules_version）" + "；T08 起演进 17（验证框架 protocol/validation 表；版本只增不减）");    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);

    const tables = schemaRows(d)
      .filter((r) => r.type === "table")
      .map((r) => r.name);
    for (const t of [...OLD_TABLES, ...V11_TABLES]) {
      assert.ok(tables.includes(t), `应有表 ${t}`);
    }

    for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
      const cols = columnsOf(d, table);
      for (const col of required) {
        assert.ok(cols.includes(col), `${table} 应有列 ${col}`);
      }
    }

    const indexes = indexNames(d);
    for (const idx of REQUIRED_INDEXES) {
      assert.ok(indexes.includes(idx), `应有索引 ${idx}`);
    }

    // 唯一约束：source_registry(provider, domain, adapter_version)
    const regUnique = uniqueIndexColumns(d, "source_registry");
    assert.ok(
      regUnique.some(
        (cols) =>
          cols.length === 3 &&
          cols[0] === "provider" &&
          cols[1] === "domain" &&
          cols[2] === "adapter_version",
      ),
      `source_registry 应有 UNIQUE(provider, domain, adapter_version)，实际 ${JSON.stringify(regUnique)}`,
    );

    // CHECK 约束（每条预置 created_at/updated_at 避免 NOT NULL 先行报错，专门探 CHECK）
    const assertCheck = (fn: () => void, what: string) =>
      assert.throws(fn, /CHECK|constraint/i, what);

    // entitlement_status 四态
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO source_registry (provider, upstream_family, domain, adapter_version, entitlement_status, created_at, updated_at)
             VALUES ('x-check', 'f', 'quote', 'v1', 'no-such-status', ?, ?)`,
          )
          .run(NOW, NOW),
      "entitlement_status 必须限四态",
    );
    // purpose 三态
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO source_registry (provider, upstream_family, domain, adapter_version, purpose, created_at, updated_at)
             VALUES ('y-check', 'f', 'quote', 'v1', 'no-such-purpose', ?, ?)`,
          )
          .run(NOW, NOW),
      "purpose 必须限三态",
    );
    // source_registry.status 三态
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO source_registry (provider, upstream_family, domain, adapter_version, status, created_at, updated_at)
             VALUES ('z-check', 'f', 'quote', 'v1', 'no-such-status', ?, ?)`,
          )
          .run(NOW, NOW),
      "source_registry.status 必须限三态",
    );
    // conflict.status 三态
    const srcId = insertSource(d, "check-conflict", "quote");
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO conflict (domain, instrument_id, event_at, candidates, tolerance, status, created_at)
             VALUES ('quote', 'SH600519', ?, '[]', 'tol', 'no-such-status', ?)`,
          )
          .run(NOW, NOW),
      "conflict.status 必须限三态",
    );
    // source_check_log.check_type 四级
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO source_check_log (source_id, checked_at, check_type, result)
             VALUES (?, ?, 'no-such-type', 'pass')`,
          )
          .run(srcId, NOW),
      "check_type 必须限四级",
    );
    // source_check_log.result 三态
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO source_check_log (source_id, checked_at, check_type, result)
             VALUES (?, ?, 'fresh', 'no-such-result')`,
          )
          .run(srcId, NOW),
      "check result 必须限三态",
    );

    // 外键声明（PRAGMA foreign_key_list）
    const fkOf = (table: string) =>
      (d.pragma(`foreign_key_list("${table}")`) as { table: string; from: string }[]).map(
        (f) => `${f.from}->${f.table}`,
      );
    assert.ok(fkOf("raw_revision").includes("source_id->source_registry"), "raw_revision.source_id 外键");
    assert.ok(fkOf("clean_revision").includes("raw_id->raw_revision"), "clean_revision.raw_id 外键");
    assert.ok(fkOf("source_check_log").includes("source_id->source_registry"), "source_check_log.source_id 外键");

    // 外键生效：不存在的 source_id / raw_id 拒绝
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, ingested_at, payload)
             VALUES (999999, 'SH600519', 'quote', ?, ?, '{}')`,
          )
          .run(NOW, NOW),
      "raw_revision.source_id 外键必须生效",
    );
    const rawId = insertRaw(d, srcId);
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std)
             VALUES (999999, 'tv1', '元', '{}')`,
          )
          .run(),
      "clean_revision.raw_id 外键必须生效",
    );

    // 唯一(provider, domain, adapter_version) 行为：重复登记拒绝，不同 adapter_version 允许
    insertSource(d, "test-src", "quote"); // 首登成功
    assertCheck(
      () => insertSource(d, "test-src", "quote"),
      "同 (provider, domain, adapter_version) 重复登记必须拒绝",
    );
    const dup = d
      .prepare(
        `INSERT INTO source_registry
           (provider, upstream_family, domain, adapter_version, created_at, updated_at)
         VALUES ('test-src', 'test-family', 'quote', 'v2', ?, ?)`,
      )
      .run(NOW, NOW);
    assert.ok(Number(dup.lastInsertRowid) > 0, "同 provider/domain 换 adapter_version 允许独立登记行");

    assert.ok(integrityOk(d));
    assert.deepEqual(foreignKeyViolations(d), []);
    d.close();
  });
});

// ---------------------------------------------------------------------------
// 2. 旧表结构零变化（v8/v9/v10 全部既有表）
// ---------------------------------------------------------------------------

test("v11 迁移：既有 15 表结构（建表 SQL/索引）逐字节不变", () => {
  withTemp("mig-v11-oldschema-", ({ file }) => {
    buildV10(file, (d) => seedV10Fixture(d));
    const pre = openDbFile(file);
    const preSchema = oldSchemaRows(pre);
    const preColumns = Object.fromEntries(OLD_TABLES.map((t) => [t, columnsOf(pre, t)]));
    pre.close();

    // 只迁到 v11（后续批次 v12..v14 各自批内演进；本用例锁定 v11 迁移自身零改动旧表）
    const mid = openDbFile(file);
    runMigrations(mid, { targetVersion: 11 });
    mid.close();

    const post = openDbFile(file);
    assert.equal(
      Number(post.pragma("user_version", { simple: true })),
      11,
      "前置：必须已完成 v11 迁移",
    );
    assert.deepEqual(oldSchemaRows(post), preSchema, "v11 不得改动旧表/旧索引的建表 SQL");
    for (const t of OLD_TABLES) {
      assert.deepEqual(columnsOf(post, t), preColumns[t], `${t} 列定义/顺序必须不变`);
    }
    post.close();
  });
});

// ---------------------------------------------------------------------------
// 3. 幂等：v11 首跑 + 复跑零变化
// ---------------------------------------------------------------------------

test("v11 幂等：正常库首跑 → 复跑零变化（表/行/结构/版本全一致）", () => {
  withTemp("mig-v11-idempotent-", ({ file }) => {
    buildV10(file, (d) => seedV10Fixture(d));
    migrateFull(file);

    const d = openDbFile(file);
    const first = fullState(d);
    const firstDigest = stateDigest(d);
    assert.equal(first.userVersion, TARGET_SCHEMA_VERSION);
    const registryBefore = tableCount(d, "source_registry");

    runMigrations(d); // 同连接复跑
    assert.deepEqual(fullState(d), first, "复跑必须无任何变化");
    assert.equal(stateDigest(d), firstDigest);
    assert.equal(tableCount(d, "source_registry"), registryBefore, "登记行不得重复插入");
    d.close();

    // 模拟服务重启：关库重开再迁移
    migrateFull(file);
    const again = openDbFile(file);
    assert.deepEqual(fullState(again), first);
    again.close();
  });
});

test("v11 幂等：v11 对象已存在但 user_version 回拨 10（崩溃重试）→ 登记行/迁移零重复", () => {
  withTemp("mig-v11-replay-", ({ file }) => {
    buildV10(file, (d) => seedV10Fixture(d));
    migrateFull(file);

    const d = openDbFile(file);
    const before = fullState(d);
    const registryBefore = tableCount(d, "source_registry");
    assert.ok(registryBefore > 0, "前置：首跑应导入 legacy 登记行");

    d.pragma("user_version = 10");
    runMigrations(d);

    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    assert.deepEqual(fullState(d), before, "崩溃重试不得产生任何数据/结构变化");
    assert.equal(tableCount(d, "source_registry"), registryBefore, "legacy 登记行不得重复导入");
    d.close();
  });
});

// ---------------------------------------------------------------------------
// 4. legacy 种子登记：源族/口径/幂等（任务书 1.6 + 2）
// ---------------------------------------------------------------------------

test("v11 legacy 种子：登记行齐全、源族正确、D04 口径（explore/candidate + unknown）", () => {
  withTemp("mig-v11-seed-", ({ file }) => {
    buildV10(file, (d) => seedV10Fixture(d));
    migrateFull(file);

    const d = openDbFile(file);
    const rows = d
      .prepare(
        `SELECT provider, upstream_family, domain, purpose, status, entitlement_status,
                region, adapter_version, unit_mapping, timezone, notes
         FROM source_registry ORDER BY provider, domain`,
      )
      .all() as {
      provider: string;
      upstream_family: string;
      domain: string;
      purpose: string;
      status: string;
      entitlement_status: string;
      region: string;
      adapter_version: string;
      unit_mapping: string;
      timezone: string;
      notes: string | null;
    }[];

    // 逐条期望：存在 + family + purpose + status + entitlement
    for (const exp of EXPECTED_LEGACY_REGISTRY) {
      const hit = rows.find((r) => r.provider === exp.provider && r.domain === exp.domain);
      assert.ok(hit, `应登记 ${exp.provider}/${exp.domain}`);
      assert.equal(hit.upstream_family, exp.family, `${exp.provider}/${exp.domain} 源族必须 ${exp.family}`);
      assert.equal(hit.purpose, exp.purpose, `${exp.provider}/${exp.domain} purpose 必须 ${exp.purpose}`);
      assert.equal(hit.status, exp.status, `${exp.provider}/${exp.domain} status 必须 ${exp.status}`);
      assert.equal(
        hit.entitlement_status,
        exp.entitlementStatus,
        `${exp.provider}/${exp.domain} entitlement 必须 unknown（不虚造授权）`,
      );
      assert.equal(hit.region, "CN", "region 默认 CN");
      assert.ok(hit.adapter_version, "adapter_version 必填");
      assert.ok(hit.unit_mapping, "unit_mapping 必填（默认 '{}'）");
      assert.equal(hit.timezone, "Asia/Shanghai", "timezone 默认 Asia/Shanghai");
    }

    // 同源疑点：tencent 两行同 family；eastmoney 两行同 family；侧车标代理族
    const tencent = rows.filter((r) => r.provider === "tencent-tx");
    assert.ok(tencent.length >= 2, "腾讯日线+因子两条登记行");
    assert.ok(
      tencent.every((r) => r.upstream_family === "tencent"),
      "stock-api 腾讯日线与侧车腾讯因子同 family='tencent'（05 条款 1 同源疑点）",
    );
    const east = rows.filter((r) => r.provider === "eastmoney-push2");
    assert.ok(east.length >= 2, "东财快照+涨停池两条登记行");
    assert.ok(
      east.every((r) => r.upstream_family === "eastmoney"),
      "东财快照与包装后的东财结果同 family='eastmoney'（05 条款 1）",
    );
    const sidecar = rows.filter((r) => r.provider === "akshare-sidecar");
    assert.ok(sidecar.length >= 2, "侧车 calendar/meta 两条登记行");
    assert.ok(
      sidecar.every((r) => r.upstream_family === "akshare-proxy"),
      "侧车是代理不是独立源：family='akshare-proxy'",
    );
    // 代理族注释：上游归属说明落 notes（unit_mapping 旁注释字段）
    for (const r of sidecar) {
      assert.ok(
        r.notes && /tencent|eastmoney|上游/i.test(r.notes),
        `侧车 ${r.domain} 的 notes 必须说明上游归属（实际：${r.notes}）`,
      );
    }

    // 未授权候选（D04）：paused + candidate + unknown
    // 期1A 起（hithink-source-1a）：ifind 另有 v19 v1-api 探索行（explore/active/unknown），
    // 本断言收窄到 v11 种子行（adapter_version='v0-unauthorized'）——D04 口径对未授权候选不变。
    for (const p of ["tushare", "investoday", "ifind"]) {
      const cand = rows.filter((r) => r.provider === p && r.adapter_version === "v0-unauthorized");
      assert.ok(cand.length >= 1, `${p} 应登记为候选`);
      assert.ok(
        cand.every((r) => r.purpose === "candidate" && r.status === "paused" && r.entitlement_status === "unknown"),
        `${p} 必须 candidate/paused/unknown（D04：无授权不接，仅登记）`,
      );
    }

    // 生产现有源 purpose 必须是 explore 而非 production（D05：单源仅探索，白名单未建）
    for (const p of ["tencent-tx", "eastmoney-push2", "akshare-sidecar"]) {
      assert.ok(
        rows.filter((r) => r.provider === p).every((r) => r.purpose === "explore"),
        `${p} 现役源仅 explore（D05 口径）`,
      );
    }

    assert.ok(integrityOk(d));
    assert.deepEqual(foreignKeyViolations(d), []);
    d.close();
  });
});

test("v11 legacy 种子幂等：迁移复跑/崩溃重试不重复插入登记行", () => {
  withTemp("mig-v11-seed-idem-", ({ file }) => {
    buildV10(file, (d) => seedV10Fixture(d));
    migrateFull(file);

    const d = openDbFile(file);
    const first = tableCount(d, "source_registry");
    assert.ok(first >= EXPECTED_LEGACY_REGISTRY.length, "前置：首跑已插入种子");

    // 同连接复跑 + 关库重开复跑
    runMigrations(d);
    migrateFull(file);
    const again = openDbFile(file);
    assert.equal(tableCount(again, "source_registry"), first, "复跑不重复插入登记行");

    // 崩溃重试：版本回拨
    again.pragma("user_version = 10");
    runMigrations(again);
    assert.equal(tableCount(again, "source_registry"), first, "崩溃重试不重复插入登记行");
    again.close();
  });
});

// ---------------------------------------------------------------------------
// 5. 原子回滚：两个失败点，表结构/版本零残留
// ---------------------------------------------------------------------------

test("v11 原子回滚：建表中途失败 → user_version 停 10 且新表零残留", () => {
  withTemp("mig-v11-rollback-ddl-", ({ file }) => {
    buildV10(file, (d) => seedV10Fixture(d));
    const d = openDbFile(file);

    // 人为制造中途失败：预置同名 source_registry（除 notes 外与正式表同列），
    // 使种子 INSERT 因缺 notes 列在种子阶段失败（覆盖 DDL 之后的失败点；
    // 与 v9 夹具同风格：预置缺列冲突表，其余 DDL 均可成功，最后在导入时炸）。
    d.exec(
      `CREATE TABLE source_registry (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         provider TEXT NOT NULL,
         upstream_family TEXT NOT NULL,
         domain TEXT NOT NULL,
         asset_class TEXT,
         region TEXT NOT NULL DEFAULT 'CN',
         adapter_version TEXT NOT NULL,
         unit_mapping TEXT NOT NULL DEFAULT '{}',
         timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
         expected_update_at TEXT,
         budget_ms INTEGER,
         entitlement_id TEXT,
         entitlement_status TEXT NOT NULL DEFAULT 'unknown',
         purpose TEXT NOT NULL DEFAULT 'explore',
         status TEXT NOT NULL DEFAULT 'active',
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL
       );`,
    );

    assert.throws(() => runMigrations(d), /notes|no column named/i, "迁移必须在种子阶段失败");
    assert.equal(Number(d.pragma("user_version", { simple: true })), 10, "失败后 user_version 不得推进");

    const tables = schemaRows(d)
      .filter((r) => r.type === "table")
      .map((r) => r.name);
    for (const t of ["raw_revision", "clean_revision", "conflict", "source_check_log"]) {
      assert.ok(!tables.includes(t), `失败回滚后不得残留表 ${t}`);
    }
    // 预置冲突表保持原样（缺 notes），不被迁移“修补”
    assert.ok(!columnsOf(d, "source_registry").includes("notes"));
    assert.ok(!indexNames(d).includes("idx_raw_revision_source_instrument"), "不得残留半建索引");
    assert.deepEqual(foreignKeyViolations(d), []);
    assert.ok(integrityOk(d));

    // 清障后重跑可成功（证明失败未污染后续迁移）
    d.exec(`DROP TABLE source_registry;`);
    runMigrations(d);
    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    const tables2 = schemaRows(d)
      .filter((r) => r.type === "table")
      .map((r) => r.name);
    for (const t of V11_TABLES) assert.ok(tables2.includes(t), `清障重跑后应有表 ${t}`);
    assert.ok(tableCount(d, "source_registry") >= EXPECTED_LEGACY_REGISTRY.length, "清障重跑后种子齐全");
    assert.ok(integrityOk(d));
    d.close();
  });
});

// ---------------------------------------------------------------------------
// 6. v10→v11 升级夹具：既有 v8/v9/v10 表与数据零丢失
// ---------------------------------------------------------------------------

test("v11 升级：v10 库 → v11，既有表与数据零丢失、新表可用、复跑幂等", () => {
  withTemp("mig-v11-upgrade-", ({ file }) => {
    buildV10(file, (d) => seedV10Fixture(d));
    const pre = openDbFile(file);
    const preRows = oldTableRows(pre);
    const preColumns = Object.fromEntries(OLD_TABLES.map((t) => [t, columnsOf(pre, t)]));
    pre.close();

    // 只迁到 v11（v12..v14 后续批次各自演进；本用例锁定 v11 升级零丢失旧数据）
    const mid = openDbFile(file);
    runMigrations(mid, { targetVersion: 11 });
    mid.close();

    const d = openDbFile(file);
    assert.equal(Number(d.pragma("user_version", { simple: true })), 11, "前置：已完成 v11 升级");

    // 既有表逐行零丢失
    assert.deepEqual(oldTableRows(d), preRows, "既有 15 表逐行快照必须完全一致");
    for (const t of OLD_TABLES) {
      assert.deepEqual(columnsOf(d, t), preColumns[t], `${t} 列集合不得变化`);
    }

    // 旧读写路径仍可用（旧版应用语义）
    d.prepare(
      `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
       VALUES ('SH600000', '浦发银行', 100, 7.5, '2026-12-22', 'v11 后旧路径写入', ?, ?)`,
    ).run(NOW, NOW);
    assert.equal(tableCount(d, "positions"), 2, "旧写入成功且未被迁移抹掉");

    // 新表可写：raw → clean 链 + conflict + check_log
    const srcId = insertSource(d, "upgrade-src", "daily-kline");
    const rawId = insertRaw(d, srcId);
    d.prepare(
      `INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks)
       VALUES (?, 'tv1', '元', ?, ?)`,
    ).run(rawId, JSON.stringify({ close: 1700 }), JSON.stringify({ lowLeHigh: true }));
    d.prepare(
      `INSERT INTO conflict (domain, instrument_id, event_at, candidates, tolerance, created_at)
       VALUES ('daily-kline', 'SH600519', ?, ?, 'strict-eq', ?)`,
    ).run(
      "2026-12-18T15:00:00+08:00",
      JSON.stringify([{ sourceId: srcId, family: "tencent", value: 1700, unit: "元", eventAt: "2026-12-18T15:00:00+08:00" }]),
      NOW,
    );
    d.prepare(
      `INSERT INTO source_check_log (source_id, checked_at, check_type, result, detail, latency_ms)
       VALUES (?, ?, 'fresh', 'pass', 'ok', 12)`,
    ).run(srcId, NOW);

    // 复跑幂等（局部复迁到 v11；若复用 runMigrations(d) 会继续执行 v12..v14 改变状态）
    const first = fullState(d);
    const firstDigest = stateDigest(d);
    runMigrations(d, { targetVersion: 11 });
    assert.deepEqual(fullState(d), first, "复跑必须零变化");
    assert.equal(stateDigest(d), firstDigest);

    assert.ok(integrityOk(d));
    assert.deepEqual(foreignKeyViolations(d), []);
    d.close();
  });
});
