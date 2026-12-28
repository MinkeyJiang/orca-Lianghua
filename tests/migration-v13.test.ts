/**
 * S1-T06-A · v13 快照存储与点时查询（存储层）—— 失败测试先行
 * ================================
 * 先红后绿：本文件在 v13 实现前应红（无 snapshot/snapshot_item/snapshot_gap/event_ledger
 * 表、TARGET_SCHEMA_VERSION 仍为 12），实现后全绿。
 * 全部库文件在 os.tmpdir() 下，hermetic（12：隔离数据库、固定时钟、无网络）。
 *
 * 依据：任务书 §1（v13 四表契约）；05「点时快照与血缘」；07 v10 快照行 + 共用规则；
 * 04 R06「旧 K 不猜采集时间」；12 C06「晚披露修订不影响原快照摘要」+「快照不引用未来行」。
 *
 * 先红证据：scratch/evidence/t06a-red-index.md + t06a-red-*.log（S0 固化要求）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FIXED_NOW,
  OLD_TABLES_V13,
  REQUIRED_COLUMNS_V13,
  REQUIRED_INDEXES_V13,
  V13_TABLES,
  buildV12,
  columnsOf,
  foreignKeyViolations,
  indexNames,
  integrityOk,
  makeTempDb,
  migrateFull,
  openDbFile,
  removeTempDb,
  schemaRows,
  seedV12Fixture,
  tableCount,
  tableNames,
  uniqueIndexColumns,
  v12TableRows,
} from "./migration-v13-helpers.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";

const NOW = FIXED_NOW;

function withTemp<T>(prefix: string, fn: (t: { dir: string; file: string }) => T): T {
  const t = makeTempDb("mig-v13-");
  try {
    return fn({ ...t, prefix });
  } finally {
    removeTempDb(t);
  }
}

// ---------------------------------------------------------------------------
// 1. 结构：四表 / 字段 / 索引 / 唯一 / 外键 / CHECK
// ---------------------------------------------------------------------------

test("v13 迁移：目标版本 13，四张新表字段/索引/唯一约束/外键/CHECK 齐全", () => {
  withTemp("schema-", () => {
    const file = makeTempDb("v13-schema-").file;
    const d = openDbFile(file);
    runMigrations(d);

assert.ok(TARGET_SCHEMA_VERSION >= 13, "T06-A：TARGET_SCHEMA_VERSION 演进 12→13 在案（快照存储与事件账）；后续批次只增不减", );
  assert.ok(TARGET_SCHEMA_VERSION >= 16, "T06-A→T10：TARGET_SCHEMA_VERSION 演进 12→13（快照存储与事件账）→14（T10 跟踪批次引用与缺因列），16=S2-T07 统一撮合引擎五表（run/fill_event/equity/cost_rule/rules_version）" + "；T08 起演进 17（验证框架 protocol/validation 表；版本只增不减）");    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);

    const tables = tableNames(d);
    for (const t of V13_TABLES) {
      assert.ok(tables.includes(t), `应有表 ${t}`);
    }

    for (const [table, required] of Object.entries(REQUIRED_COLUMNS_V13)) {
      const cols = columnsOf(d, table);
      for (const col of required) {
        assert.ok(cols.includes(col), `${table} 应有列 ${col}`);
      }
    }

    const indexes = indexNames(d);
    for (const idx of REQUIRED_INDEXES_V13) {
      assert.ok(indexes.includes(idx), `应有索引 ${idx}`);
    }

    // 唯一约束：snapshot(snapshot_id)（幂等定位键）
    const snapUnique = uniqueIndexColumns(d, "snapshot");
    assert.ok(
      snapUnique.some((cols) => cols.length === 1 && cols[0] === "snapshot_id"),
      `snapshot 应有 UNIQUE(snapshot_id)，实际 ${JSON.stringify(snapUnique)}`,
    );

    // CHECK 约束（每条预置必填列，专门探 CHECK）
    const assertCheck = (fn: () => void, what: string) =>
      assert.throws(fn, /CHECK|constraint/i, what);

    // snapshot.status 二态
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO snapshot (snapshot_id, as_of, decision_at, universe_id, digest, status, created_at)
             VALUES ('snap-x', '2026-12-22', ?, 'u1', 'd0', 'no-such-status', ?)`,
          )
          .run(NOW, NOW),
      "snapshot.status 必须限二态",
    );
    // snapshot_item.reconstruction 二态（★历史重建单列）
    const snapId = (
      d
        .prepare(
          `INSERT INTO snapshot (snapshot_id, as_of, decision_at, universe_id, digest, created_at)
           VALUES ('snap-c', '2026-12-22', ?, 'u1', 'd0', ?)`,
        )
        .run(NOW, NOW) as { lastInsertRowid: number | bigint }
    ).lastInsertRowid;
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO snapshot_item (snapshot_id, domain, instrument_id, reconstruction)
             VALUES ('snap-c', 'daily-kline', 'SH600519', 'no-such-mode')`,
          )
          .run(),
      "snapshot_item.reconstruction 必须限二态（actual/rebuilt）",
    );
    // snapshot_gap.reason 四态（★B/A06 excluded 契约）
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO snapshot_gap (snapshot_id, domain, instrument_id, reason)
             VALUES ('snap-c', 'daily-kline', NULL, 'NO_SUCH_REASON')`,
          )
          .run(),
      "snapshot_gap.reason 必须限四态",
    );
    // event_ledger.event_type 四态（★B 语义层核心）
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO event_ledger (instrument_id, event_type, event_date, published_at, ingested_at)
             VALUES ('SH600519', 'no-such-type', '2026-12-18', ?, ?)`,
          )
          .run(NOW, NOW),
      "event_ledger.event_type 必须限四态",
    );
    // event_ledger.confidence 三态（★疑点阻断键）
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO event_ledger (instrument_id, event_type, event_date, published_at, ingested_at, confidence)
             VALUES ('SH600519', 'split', '2026-12-18', ?, ?, 'no-such')`,
          )
          .run(NOW, NOW),
      "event_ledger.confidence 必须限三态",
    );

    // 外键声明
    const fkOf = (table: string) =>
      (d.pragma(`foreign_key_list("${table}")`) as { table: string; from: string }[]).map(
        (f) => `${f.from}->${f.table}`,
      );
    assert.ok(fkOf("snapshot_item").includes("snapshot_id->snapshot"), "snapshot_item.snapshot_id 外键");
    assert.ok(fkOf("snapshot_item").includes("clean_revision_id->clean_revision"), "snapshot_item.clean_revision_id 外键");
    assert.ok(fkOf("snapshot_item").includes("raw_revision_id->raw_revision"), "snapshot_item.raw_revision_id 外键");
    assert.ok(fkOf("snapshot_gap").includes("snapshot_id->snapshot"), "snapshot_gap.snapshot_id 外键");
    assert.ok(fkOf("event_ledger").includes("source_raw_id->raw_revision"), "event_ledger.source_raw_id 外键");

    // 外键生效：不存在的 snapshot_id 拒绝
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO snapshot_item (snapshot_id, domain, instrument_id) VALUES ('snap-none', 'daily-kline', 'SH600519')`,
          )
          .run(),
      "snapshot_item.snapshot_id 外键必须生效",
    );

    assert.ok(integrityOk(d));
    assert.deepEqual(foreignKeyViolations(d), []);
    d.close();
    removeTempDb({ dir: "", file });
  });
});

// ---------------------------------------------------------------------------
// 2. 旧表结构零变化（v1..v12 全部既有表）
// ---------------------------------------------------------------------------

test("v13 迁移：既有 20 表结构（建表 SQL/索引）逐字节不变", () => {
  withTemp("oldschema-", () => {
    const t = makeTempDb("v13-oldschema-");
    buildV12(t.file, (d) => seedV12Fixture(d));
    const pre = openDbFile(t.file);
    const preSchema = schemaRows(pre).filter((r) =>
      (OLD_TABLES_V13 as readonly string[]).includes(r.tbl_name),
    );
    const preColumns = Object.fromEntries(OLD_TABLES_V13.map((x) => [x, columnsOf(pre, x)]));
    pre.close();

    // 只迁到 v13（后续批次 v14 各自批内演进；本用例锁定 v13 迁移自身零改动旧表）
    const mid = openDbFile(t.file);
    runMigrations(mid, { targetVersion: 13 });
    mid.close();

    const post = openDbFile(t.file);
    assert.equal(
      Number(post.pragma("user_version", { simple: true })),
      13,
      "前置：必须已完成 v13 迁移",
    );
    const postSchema = schemaRows(post).filter((r) =>
      (OLD_TABLES_V13 as readonly string[]).includes(r.tbl_name),
    );
    assert.deepEqual(postSchema, preSchema, "v13 不得改动旧表/旧索引的建表 SQL");
    for (const tb of OLD_TABLES_V13) {
      assert.deepEqual(columnsOf(post, tb), preColumns[tb], `${tb} 列定义/顺序必须不变`);
    }
    post.close();
    removeTempDb(t);
  });
});

// ---------------------------------------------------------------------------
// 3. 幂等：v13 首跑 + 复跑零变化 + 崩溃重试
// ---------------------------------------------------------------------------

test("v13 幂等：正常库首跑 → 复跑零变化（表/行/结构/版本全一致）", () => {
  withTemp("idem-", () => {
    const t = makeTempDb("v13-idem-");
    buildV12(t.file, (d) => seedV12Fixture(d));
    migrateFull(t.file);

    const d = openDbFile(t.file);
    const before = {
      userVersion: Number(d.pragma("user_version", { simple: true })),
      schema: schemaRows(d),
      data: Object.fromEntries(V13_TABLES.map((x) => [x, tableCount(d, x)])),
      oldRows: v12TableRows(d),
    };
    assert.equal(before.userVersion, TARGET_SCHEMA_VERSION);

    runMigrations(d); // 同连接复跑
    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    for (const x of V13_TABLES) {
      assert.equal(tableCount(d, x), before.data[x], `复跑不得改变 ${x} 行数`);
    }
    assert.deepEqual(v12TableRows(d), before.oldRows, "复跑不得改动既有表数据");
    d.close();

    // 模拟服务重启：关库重开再迁移
    migrateFull(t.file);
    const again = openDbFile(t.file);
    assert.equal(Number(again.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    for (const x of V13_TABLES) assert.equal(tableCount(again, x), before.data[x]);
    again.close();
    removeTempDb(t);
  });
});

test("v13 幂等：v13 对象已存在但 user_version 回拨 12（崩溃重试）→ 零重复", () => {
  withTemp("replay-", () => {
    const t = makeTempDb("v13-replay-");
    buildV12(t.file, (d) => seedV12Fixture(d));
    migrateFull(t.file);

    const d = openDbFile(t.file);
    const counts = Object.fromEntries(V13_TABLES.map((x) => [x, tableCount(d, x)]));
    d.pragma("user_version = 12");
    runMigrations(d);

    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    for (const x of V13_TABLES) {
      assert.equal(tableCount(d, x), counts[x], `崩溃重试不得重复 ${x} 内容`);
    }
    d.close();
    removeTempDb(t);
  });
});

// ---------------------------------------------------------------------------
// 4. v12→v13 升级：存量零丢失断言（任务书 §1.5/§4）
// ---------------------------------------------------------------------------

test("v13 升级：v12 库 → v13，既有 20 表逐行零丢失、新表可用、复跑幂等", () => {
  withTemp("upgrade-", () => {
    const t = makeTempDb("v13-upgrade-");
    buildV12(t.file, (d) => seedV12Fixture(d));
    const pre = openDbFile(t.file);
    const preRows = v12TableRows(pre);
    const preColumns = Object.fromEntries(OLD_TABLES_V13.map((x) => [x, columnsOf(pre, x)]));
    pre.close();

    // 只迁到 v13（v14 后续批次各自演进；本用例锁定 v13 升级零丢失旧数据）
    const mid = openDbFile(t.file);
    runMigrations(mid, { targetVersion: 13 });
    mid.close();

    const d = openDbFile(t.file);
    assert.equal(Number(d.pragma("user_version", { simple: true })), 13, "前置：已完成 v13 升级");

    // 既有表逐行零丢失
    assert.deepEqual(v12TableRows(d), preRows, "既有 20 表逐行快照必须完全一致（v12 存量零丢失）");
    for (const tb of OLD_TABLES_V13) {
      assert.deepEqual(columnsOf(d, tb), preColumns[tb], `${tb} 列集合不得变化`);
    }

    // 旧读写路径仍可用
    d.prepare(
      `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
       VALUES ('SH600000', '浦发银行', 100, 7.5, '2026-12-23', 'v13 后旧路径写入', ?, ?)`,
    ).run(NOW, NOW);
    assert.equal(tableCount(d, "positions"), 2, "旧写入成功且未被迁移抹掉");

    // 新表可写：snapshot + item + gap + event_ledger（含 reconstruction 标记）
    d.prepare(
      `INSERT INTO snapshot (snapshot_id, as_of, decision_at, universe_id, digest, created_at)
       VALUES ('snap-up', '2026-12-18', '2026-12-18T15:00:00+08:00', 'u-test', 'dg-up', ?)`,
    ).run(NOW);
    // 复跑幂等基准：升级写入后先取一次既有表快照（新表写入不影响既有表）
    const afterNewWrites = v12TableRows(d);
    d.prepare(
      `INSERT INTO snapshot_item (snapshot_id, domain, instrument_id, clean_revision_id, reconstruction)
       VALUES ('snap-up', 'daily-kline', 'SH600519', 1, 'actual')`,
    ).run();
    d.prepare(
      `INSERT INTO snapshot_gap (snapshot_id, domain, instrument_id, reason, detail)
       VALUES ('snap-up', 'factor', 'SH600519', 'UNAVAILABLE_AT_TIME', '因子缺口')`,
    ).run();
    d.prepare(
      `INSERT INTO event_ledger (instrument_id, event_type, event_date, split_ratio, published_at, ingested_at, confidence)
       VALUES ('SH600519', 'split', '2026-12-18', '1:4', '2026-12-17T16:00:00+08:00', '2026-12-17T16:05:00+08:00', 'confirmed')`,
    ).run();

    // 复跑幂等（局部复迁到 v13；若复用 runMigrations(d) 会继续执行 v14 改变状态）
    runMigrations(d, { targetVersion: 13 });
    assert.equal(Number(d.pragma("user_version", { simple: true })), 13);
    assert.deepEqual(v12TableRows(d), afterNewWrites, "复跑不得改动既有表（含升级后新写入行）");

    assert.ok(integrityOk(d));
    assert.deepEqual(foreignKeyViolations(d), []);
    d.close();
    removeTempDb(t);
  });
});

// ---------------------------------------------------------------------------
// 5. 原子回滚：建表中途失败 → 版本不推进、新表零残留
// ---------------------------------------------------------------------------

test("v13 原子回滚：建表中途失败 → user_version 停 12 且新表零残留", () => {
  withTemp("rollback-", () => {
    const t = makeTempDb("v13-rollback-");
    buildV12(t.file, (d) => seedV12Fixture(d));
    const d = openDbFile(t.file);

    // 人为制造中途失败：预置同名 snapshot 表（缺 as_of 列），使 snapshot_item
    // 建表后写入/索引阶段失败（与 v9/v11 夹具同风格：预置缺列冲突表）。
    d.exec(
      `CREATE TABLE snapshot (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         snapshot_id TEXT NOT NULL UNIQUE,
         decision_at TEXT NOT NULL,
         universe_id TEXT NOT NULL,
         digest TEXT NOT NULL,
         status TEXT NOT NULL DEFAULT 'frozen' CHECK (status IN ('frozen','superseded')),
         created_at TEXT NOT NULL
       );`,
    );

    assert.throws(() => runMigrations(d), /as_of|no column named/i, "迁移必须在 v13 阶段失败");
    assert.equal(Number(d.pragma("user_version", { simple: true })), 12, "失败后 user_version 不得推进");

    const tables = tableNames(d);
    for (const x of ["snapshot_item", "snapshot_gap", "event_ledger"]) {
      assert.ok(!tables.includes(x), `失败回滚后不得残留表 ${x}`);
    }
    assert.ok(!columnsOf(d, "snapshot").includes("as_of"), "预置冲突表保持原样（缺 as_of），不被迁移修补");
    assert.ok(!indexNames(d).includes("idx_snapshot_item_snapshot"), "不得残留半建索引");
    assert.deepEqual(foreignKeyViolations(d), []);
    assert.ok(integrityOk(d));

    // 清障后重跑可成功（证明失败未污染后续迁移）
    d.exec(`DROP TABLE snapshot;`);
    runMigrations(d);
    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    const tables2 = tableNames(d);
    for (const x of V13_TABLES) assert.ok(tables2.includes(x), `清障重跑后应有表 ${x}`);
    assert.ok(integrityOk(d));
    d.close();
    removeTempDb(t);
  });
});

// ---------------------------------------------------------------------------
// 6. 红线保护：superseded 状态与 status CHECK + 旧快照行永不修改的约束面
// ---------------------------------------------------------------------------

test("v13 结构：snapshot.status 支持 superseded；UNIQUE(snapshot_id) 拒绝重复登记", () => {
  withTemp("immutable-", () => {
    const t = makeTempDb("v13-immutable-");
    const d = openDbFile(t.file);
    runMigrations(d);

    d.prepare(
      `INSERT INTO snapshot (snapshot_id, as_of, decision_at, universe_id, digest, status, created_at)
       VALUES ('snap-a', '2026-12-22', ?, 'u1', 'dg-a', 'frozen', ?)`,
    ).run(NOW, NOW);
    // 同 snapshot_id 重复登记拒绝（幂等键）
    assert.throws(
      () =>
        d
          .prepare(
            `INSERT INTO snapshot (snapshot_id, as_of, decision_at, universe_id, digest, status, created_at)
             VALUES ('snap-a', '2026-12-22', ?, 'u1', 'dg-a2', 'frozen', ?)`,
          )
          .run(NOW, NOW),
      /UNIQUE/i,
      "同 snapshot_id 重复登记必须拒绝",
    );
    // superseded 可标记（语义：新快照就绪后旧快照仅改状态行，digest/行内容永不修改）
    d.prepare(`UPDATE snapshot SET status = 'superseded' WHERE snapshot_id = 'snap-a'`).run();
    const row = d.prepare(`SELECT status, digest FROM snapshot WHERE snapshot_id = 'snap-a'`).get() as {
      status: string;
      digest: string;
    };
    assert.equal(row.status, "superseded");
    assert.equal(row.digest, "dg-a", "supersede 只改状态，digest 不变");
    assert.ok(integrityOk(d));
    d.close();
    removeTempDb(t);
  });
});
