/**
 * S1-T12 · v14 观察与偏好迁移（存储层）—— 失败测试先行
 * ================================
 * 先红后绿：本文件在 v14 实现前应红（无 observation/preferences 表、
 * TARGET_SCHEMA_VERSION 仍为 13），实现后全绿。
 * 全部库文件在 os.tmpdir() 下，hermetic（12：隔离数据库、固定时钟、无网络）。
 *
 * 依据：任务书 §1（v14 迁移：observation + preferences 两表；T03D/T05A 模式
 * 四段校验+防呆守卫；v13→v14 存量零丢失）；07 A12 字段；05 留存语义（行不物理删除，
 * 归档=status 变更；条件/来源引用留存）；07 v10 实体行「新增 observation、preferences」。
 *
 * 先红证据：scratch/evidence/t12-red-index.md + t12-red-*.log（S0 固化要求）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FIXED_NOW,
  OLD_TABLES_V14,
  REQUIRED_COLUMNS_V14,
  REQUIRED_INDEXES_V14,
  V14_TABLES,
  buildV13,
  canonicalJson,
  columnsOf,
  conditionDigest,
  foreignKeyViolations,
  indexNames,
  integrityOk,
  makeTempDb,
  migrateFull,
  openDbFile,
  removeTempDb,
  schemaRows,
  seedV13Fixture,
  tableCount,
  tableNames,
  uniqueIndexColumns,
  v13TableRows,
} from "./migration-v14-helpers.ts";
import { canonicalCondition, conditionDigestOf } from "../src/server/observation/condition.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";

const NOW = FIXED_NOW;

function withTemp<T>(prefix: string, fn: (t: { dir: string; file: string }) => T): T {
  const t = makeTempDb("mig-v14-");
  try {
    return fn({ ...t, prefix });
  } finally {
    removeTempDb(t);
  }
}

// ---------------------------------------------------------------------------
// 1. 结构：两表 / 字段 / 索引 / 唯一 / CHECK
// ---------------------------------------------------------------------------

test("v14 迁移：目标版本 14，两张新表字段/索引/唯一约束/CHECK 齐全", () => {
  withTemp("schema-", () => {
    const file = makeTempDb("v14-schema-").file;
    const d = openDbFile(file);
    runMigrations(d);

    assert.ok(TARGET_SCHEMA_VERSION >= 16, "T12：observation/preferences 在 v14 落表（S1 集成裁定：T10 signal_tracker 顺延 v15），16=S2-T07 统一撮合引擎五表（run/fill_event/equity/cost_rule/rules_version）" + "；T08 起演进 17（验证框架 protocol/validation 表；版本只增不减）");
    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);

    const tables = tableNames(d);
    for (const t of V14_TABLES) {
      assert.ok(tables.includes(t), `应有表 ${t}`);
    }

    for (const [table, required] of Object.entries(REQUIRED_COLUMNS_V14)) {
      const cols = columnsOf(d, table);
      for (const col of required) {
        assert.ok(cols.includes(col), `${table} 应有列 ${col}`);
      }
    }

    const indexes = indexNames(d);
    for (const idx of REQUIRED_INDEXES_V14) {
      assert.ok(indexes.includes(idx), `应有索引 ${idx}`);
    }

    // CHECK 约束（枚举面）
    const assertCheck = (fn: () => void, what: string) =>
      assert.throws(fn, /CHECK|constraint/i, what);

    // observation.status 二态（active/archived；05 留存语义：归档不删行）
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO observation (instrument_id, condition, condition_canonical, condition_digest, status, created_at, updated_at)
             VALUES ('SH600519', '{}', '{}', 'd0', 'no-such-status', ?, ?)`,
          )
          .run(NOW, NOW),
      "observation.status 必须限二态（active/archived）",
    );
    // preferences：同 user 同 key 唯一（幂等 upsert 定位键）
    d.prepare(
      `INSERT INTO preferences (user_key, pref_key, pref_value, created_at, updated_at)
       VALUES ('local', 'density', '"comfortable"', ?, ?)`,
    ).run(NOW, NOW);
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO preferences (user_key, pref_key, pref_value, created_at, updated_at)
             VALUES ('local', 'density', '"compact"', ?, ?)`,
          )
          .run(NOW, NOW),
      "preferences 同 user_key+pref_key 重复必须拒绝（UNIQUE）",
    );

    // 重复条件幂等键：UNIQUE(instrument_id, condition_digest)
    d.prepare(
      `INSERT INTO observation (instrument_id, condition, condition_canonical, condition_digest, status, created_at, updated_at)
       VALUES ('SH600519', '{}', '{}', 'dg-x', 'active', ?, ?)`,
    ).run(NOW, NOW);
    assertCheck(
      () =>
        d
          .prepare(
            `INSERT INTO observation (instrument_id, condition, condition_canonical, condition_digest, status, created_at, updated_at)
             VALUES ('SH600519', '{}', '{}', 'dg-x', 'active', ?, ?)`,
          )
          .run(NOW, NOW),
      "observation 同 instrument+condition_digest 重复必须拒绝（重复条件返回原记录的存储键）",
    );

    assert.ok(integrityOk(d));
    assert.deepEqual(foreignKeyViolations(d), []);
    d.close();
    removeTempDb({ dir: "", file });
  });
});

// ---------------------------------------------------------------------------
// 2. 旧表结构零变化（v1..v13 全部既有 24 表）
// ---------------------------------------------------------------------------

test("v14 迁移：既有 24 表结构（建表 SQL/索引）逐字节不变", () => {
  withTemp("oldschema-", () => {
    const t = makeTempDb("v14-oldschema-");
    buildV13(t.file, (d) => seedV13Fixture(d));
    const pre = openDbFile(t.file);
    const preSchema = schemaRows(pre).filter((r) =>
      (OLD_TABLES_V14 as readonly string[]).includes(r.tbl_name),
    );
    const preColumns = Object.fromEntries(OLD_TABLES_V14.map((x) => [x, columnsOf(pre, x)]));
    pre.close();

    migrateFull(t.file);

    const post = openDbFile(t.file);
    assert.equal(
      Number(post.pragma("user_version", { simple: true })),
      TARGET_SCHEMA_VERSION,
      "前置：必须已完成 v14 迁移",
    );
    // S1 集成裁定：v15（T10 signal_tracker 加列）顺延在 v14 之后，signal_tracker 允许新增 5 列；
    // board-fe-2 裁定：v8/v22 对 stock_meta 走 ALTER TABLE ADD COLUMN（note/expense_ratio/
    // tracking_error/industry 可空列，只增零破坏），SQLite ADD COLUMN 会重写建表 SQL，
    // stock_meta 的 schema SQL 允许追加列尾部差异（列定义/顺序既有列不变，下方逐列断言锁定）。
    const UNCHANGED_TABLES = (OLD_TABLES_V14 as readonly string[]).filter((t) => t !== "signal_tracker" && t !== "stock_meta");
    const postSchema = schemaRows(post).filter((r) =>
      (UNCHANGED_TABLES as readonly string[]).includes(r.tbl_name),
    );
    const preSchemaU = preSchema.filter((r) => (UNCHANGED_TABLES as readonly string[]).includes(r.tbl_name));
    assert.deepEqual(postSchema, preSchemaU, "v14/v15 不得改动旧表（除 signal_tracker v15 加列、stock_meta v22 行业列追加外）的建表 SQL");
    for (const tb of UNCHANGED_TABLES) {
      assert.deepEqual(
        columnsOf(post, tb),
        preColumns[tb] as string[],
        `${tb} 列定义/顺序必须不变`,
      );
    }
    // board-fe-2：stock_meta 既有列（含 v8 三列）定义/顺序不变，industry 列只增在尾部
    assert.deepEqual(
      columnsOf(post, "stock_meta").filter((c) => c !== "industry"),
      preColumns["stock_meta"] as string[],
      "stock_meta 既有列定义/顺序必须不变（industry 为 v22 只增列）",
    );
    assert.ok(columnsOf(post, "stock_meta").includes("industry"), "stock_meta 应有 v22 行业列 industry");
    // v15 对 signal_tracker 只增 5 列（batch_job_id/revision_id/snapshot_id/t1_missing_reason/t5_missing_reason）
    const stCols = columnsOf(post, "signal_tracker");
    for (const col of ["batch_job_id", "revision_id", "snapshot_id", "t1_missing_reason", "t5_missing_reason"]) {
      assert.ok(stCols.includes(col), `signal_tracker 应有 v15 新列 ${col}`);
    }
    post.close();
    removeTempDb(t);
  });
});

// ---------------------------------------------------------------------------
// 3. 幂等：v14 首跑 + 复跑零变化 + 崩溃重试
// ---------------------------------------------------------------------------

test("v14 幂等：正常库首跑 → 复跑零变化（表/行/结构/版本全一致）", () => {
  withTemp("idem-", () => {
    const t = makeTempDb("v14-idem-");
    buildV13(t.file, (d) => seedV13Fixture(d));
    migrateFull(t.file);

    const d = openDbFile(t.file);
    const before = {
      userVersion: Number(d.pragma("user_version", { simple: true })),
      schema: schemaRows(d),
      data: Object.fromEntries(V14_TABLES.map((x) => [x, tableCount(d, x)])),
      oldRows: v13TableRows(d),
    };
    assert.equal(before.userVersion, TARGET_SCHEMA_VERSION);

    runMigrations(d); // 同连接复跑
    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    for (const x of V14_TABLES) {
      assert.equal(tableCount(d, x), before.data[x], `复跑不得改变 ${x} 行数`);
    }
    assert.deepEqual(v13TableRows(d), before.oldRows, "复跑不得改动既有表数据");
    d.close();

    // 模拟服务重启：关库重开再迁移
    migrateFull(t.file);
    const again = openDbFile(t.file);
    assert.equal(Number(again.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    for (const x of V14_TABLES) assert.equal(tableCount(again, x), before.data[x]);
    again.close();
    removeTempDb(t);
  });
});

test("v14 幂等：v14 对象已存在但 user_version 回拨 13（崩溃重试）→ 零重复", () => {
  withTemp("replay-", () => {
    const t = makeTempDb("v14-replay-");
    buildV13(t.file, (d) => seedV13Fixture(d));
    migrateFull(t.file);

    const d = openDbFile(t.file);
    const counts = Object.fromEntries(V14_TABLES.map((x) => [x, tableCount(d, x)]));
    d.pragma("user_version = 13");
    runMigrations(d);

    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    for (const x of V14_TABLES) {
      assert.equal(tableCount(d, x), counts[x], `崩溃重试不得重复 ${x} 内容`);
    }
    d.close();
    removeTempDb(t);
  });
});

// ---------------------------------------------------------------------------
// 4. v13→v14 升级：存量零丢失断言（任务书 §1）
// ---------------------------------------------------------------------------

test("v14 升级：v13 库 → v14，既有 24 表逐行零丢失、新表可用、复跑幂等", () => {
  withTemp("upgrade-", () => {
    const t = makeTempDb("v14-upgrade-");
    buildV13(t.file, (d) => seedV13Fixture(d));
    const pre = openDbFile(t.file);
    const preRows = v13TableRows(pre);
    const preCols = Object.fromEntries(OLD_TABLES_V14.map((x) => [x, columnsOf(pre, x)]));
    pre.close();

    migrateFull(t.file);

    const d = openDbFile(t.file);
    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);

    // 既有表逐行零丢失（含 v11 种子 source_registry 与夹具自选/扫描行）
    // S1 集成裁定：v15 对 signal_tracker 只增 5 列（行内容零丢失），行快照按「既有列」对比。
    // 期1A（hithink-source-1a）：v19 对 source_registry 只增三行 ifind 登记（纯数据迁移，
    // 不改 DDL）——既有行零丢失由「pre 行 ⊆ post 行」断言；全量 deepEqual 收窄为排除
    // source_registry（v14 时点冻结快照不再适用逐行全等）。
    const UNCHANGED = (OLD_TABLES_V14 as readonly string[]).filter((t) => t !== "signal_tracker" && t !== "source_registry");
    const dropV19Rows = (rows: Record<string, unknown>[]) =>
      (rows as Record<string, unknown>[]).filter(
        (r) => !(r.provider === "ifind" && String(r.adapter_version ?? "").startsWith("v1-api")),
      );
    const preRowsTrimmed = Object.fromEntries(
      Object.entries(preRows).map(([t, rows]) => [
        t,
        t === "signal_tracker"
          ? (rows as Record<string, unknown>[]).map((r) => {
              const { batch_job_id, revision_id, snapshot_id, t1_missing_reason, t5_missing_reason, ...rest } = r as Record<string, unknown>;
              void batch_job_id; void revision_id; void snapshot_id; void t1_missing_reason; void t5_missing_reason;
              return rest;
            })
          : rows,
      ]),
    );
    const postRowsTrimmed = Object.fromEntries(
      Object.entries(v13TableRows(d)).map(([t, rows]) => [
        t,
        t === "signal_tracker"
          ? (rows as Record<string, unknown>[]).map((r) => {
              const { batch_job_id, revision_id, snapshot_id, t1_missing_reason, t5_missing_reason, ...rest } = r as Record<string, unknown>;
              void batch_job_id; void revision_id; void snapshot_id; void t1_missing_reason; void t5_missing_reason;
              return rest;
            })
          : t === "source_registry"
            ? dropV19Rows(rows as Record<string, unknown>[])
            : rows,
      ]),
    );
    assert.deepEqual(postRowsTrimmed, preRowsTrimmed, "既有表逐行快照必须完全一致（v13 存量零丢失；signal_tracker 按 v15 前列集对比；source_registry 排除 v19 三行后逐行全等）");
    // v19 三行恰为「新增」：pre 中的 source_registry 行在 post 全部原样保留（含 v11 种子）
    assert.ok(
      (preRows.source_registry as Record<string, unknown>[]).every((pre) =>
        (v13TableRows(d).source_registry as Record<string, unknown>[]).some(
          (post) => JSON.stringify(post) === JSON.stringify(pre),
        ),
      ),
      "v14/v19 升级后 source_registry 既有行零丢失（pre 行全部原样保留）",
    );
    for (const tb of UNCHANGED) {
      if (tb === "stock_meta") {
        // board-fe-2：stock_meta 行快照按既有列对比（v22 只增 industry 列，列值全 NULL 不动行）
        assert.deepEqual(
          columnsOf(d, "stock_meta").filter((c) => c !== "industry"),
          preCols["stock_meta"],
          "stock_meta 既有列集合不得变化（industry 为 v22 只增列）",
        );
        continue;
      }
      assert.deepEqual(columnsOf(d, tb), preCols[tb], `${tb} 列集合不得变化`);
    }
    // v15 对 signal_tracker 只增 5 列
    const stColsUp = columnsOf(d, "signal_tracker");
    for (const col of ["batch_job_id", "revision_id", "snapshot_id", "t1_missing_reason", "t5_missing_reason"]) {
      assert.ok(stColsUp.includes(col), `signal_tracker 应有 v15 新列 ${col}`);
    }

    // 旧读写路径仍可用（夹具已 seed 1 行 positions，写入后应为 2）
  d.prepare(
      `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
       VALUES ('SH600000', '浦发银行', 100, 7.5, '2026-12-23', 'v14 后旧路径写入', ?, ?)`,
    ).run(NOW, NOW);
    assert.equal(tableCount(d, "positions"), 2, "旧写入成功且未被迁移抹掉");

    // 新表可写：observation + preferences
    d.prepare(
      `INSERT INTO observation (instrument_id, condition, condition_canonical, condition_digest, status, created_at, updated_at)
       VALUES ('SH600519', ?, ?, ?, 'active', ?, ?)`,
    ).run(
      JSON.stringify({ kind: "price_above", value: 1700 }),
      canonicalCondition({ kind: "price_above", value: 1700 }),
      conditionDigestOf({ kind: "price_above", value: 1700 }),
      NOW,
      NOW,
    );
    // 复跑幂等基准：升级写入后先取一次既有表快照（新表写入不影响既有表）
    const afterNewWrites = v13TableRows(d);
    d.prepare(
      `INSERT INTO preferences (user_key, pref_key, pref_value, created_at, updated_at)
       VALUES ('local', 'density', '"comfortable"', ?, ?)`,
    ).run(NOW, NOW);

    // 复跑幂等
    runMigrations(d);
    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    assert.deepEqual(v13TableRows(d), afterNewWrites, "复跑不得改动既有表（含升级后新写入行）");

    assert.ok(integrityOk(d));
    assert.deepEqual(foreignKeyViolations(d), []);
    d.close();
    removeTempDb(t);
  });
});

// ---------------------------------------------------------------------------
// 5. 原子回滚：建表中途失败 → 版本不推进、新表零残留
// ---------------------------------------------------------------------------

test("v14 原子回滚：建表中途失败 → user_version 停 13 且新表零残留", () => {
  withTemp("rollback-", () => {
    const t = makeTempDb("v14-rollback-");
    buildV13(t.file, (d) => seedV13Fixture(d));
    const d = openDbFile(t.file);

    // 人为制造中途失败：预置同名 observation 表（缺 condition_digest 列），使
    // 索引/唯一约束阶段失败（与 v9/v11/v13 夹具同风格：预置缺列冲突表）。
    d.exec(
      `CREATE TABLE observation (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         instrument_id TEXT NOT NULL,
         condition TEXT NOT NULL,
         status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL
       );`,
    );

    assert.throws(
      () => runMigrations(d),
      /condition_digest|no column named/i,
      "迁移必须在 v14 阶段失败",
    );
    assert.equal(Number(d.pragma("user_version", { simple: true })), 13, "失败后 user_version 不得推进");

    const tables = tableNames(d);
    for (const x of ["preferences"]) {
      assert.ok(!tables.includes(x), `失败回滚后不得残留表 ${x}`);
    }
    assert.ok(!columnsOf(d, "observation").includes("condition_digest"), "预置冲突表保持原样（缺 condition_digest），不被迁移修补");
    assert.ok(!indexNames(d).includes("idx_observation_condition_digest"), "不得残留半建索引");
    assert.deepEqual(foreignKeyViolations(d), []);
    assert.ok(integrityOk(d));

    // 清障后重跑可成功（证明失败未污染后续迁移）
    d.exec(`DROP TABLE observation;`);
    runMigrations(d);
    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    const tables2 = tableNames(d);
    for (const x of V14_TABLES) assert.ok(tables2.includes(x), `清障重跑后应有表 ${x}`);
    assert.ok(integrityOk(d));
    d.close();
    removeTempDb(t);
  });
});

// ---------------------------------------------------------------------------
// 6. 幂等键语义：同 instrument+condition 的 canonical 摘要一致（键序无关）
// ---------------------------------------------------------------------------

test("v14 结构：condition_digest 对键序无关（canonical JSON）；不同条件不同摘要", () => {
  withTemp("digest-", () => {
    const t = makeTempDb("v14-digest-");
    const d = openDbFile(t.file);
    runMigrations(d);

    // 键序不同、语义相同的条件 → 同一 canonical 摘要（重复条件判定的口径基础）
    const a = conditionDigestOf({ kind: "price_above", value: 1700 });
    const b = conditionDigestOf({ value: 1700, kind: "price_above" });
    assert.equal(a, b, "键序不同语义相同 → 同 digest（重复条件返回原记录的判定基础）");
    const c = conditionDigestOf({ kind: "price_above", value: 1800 });
    assert.notEqual(a, c, "参数不同 → 不同 digest（不得误判重复）");
    // 嵌套结构同样 canonical（对象键序无关；数组保持顺序=语义有序）
    const nested1 = conditionDigestOf({ kind: "and", parts: [{ kind: "price_above", value: 1 }, { kind: "volume_below", value: 2 }] });
    const nested2 = conditionDigestOf({ parts: [{ kind: "volume_below", value: 2 }, { kind: "price_above", value: 1 }], kind: "and" });
    assert.notEqual(nested1, nested2, "数组顺序变化视为不同条件（组合语义有序；不虚判重复）");
    const nested3 = conditionDigestOf({ parts: [{ value: 1, kind: "price_above" }, { value: 2, kind: "volume_below" }], kind: "and" });
    assert.equal(nested1, nested3, "嵌套对象键序无关");
    assert.match(a, /^[0-9a-f]{64}$/, "digest 为 SHA-256 hex");
    assert.ok(canonicalJson({ b: 1, a: 2 }) === canonicalJson({ a: 2, b: 1 }));
    d.close();
    removeTempDb(t);
  });
});
