/**
 * T03-D · v9 增量迁移 / 幂等 / 原子回滚 / legacy 导入 / 旧版读兼容
 * ================================
 * 失败测试先行：本文件在 v9 实现前应红（无 strategy_revision/job/... 表、
 * user_version 仍为 8），实现后全绿。全部库文件在 os.tmpdir() 下，hermetic。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  FIXED_NOW,
  OLD_TABLES,
  V9_TABLES,
  REQUIRED_COLUMNS,
  REQUIRED_INDEXES,
  buildV8,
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
  seedFixture,
  stateDigest,
  tableCount,
  tableRows,
  uniqueIndexColumns,
} from "./migration-v9-helpers.ts";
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

/** 插入一条可用 strategy_revision（非 legacy，params_version=2，避开 seed 唯一键） */
function insertRevision(d: Database.Database): number {
    const info = d
      .prepare(
        `INSERT INTO strategy_revision
         (name, strategy_version, params_version, params_json, status, source, legacy, created_at, imported_at)
       VALUES ('ma_cross', 'v1', 2, ?, 'active', 'registry', 0, ?, ?)`,
    )
    .run(JSON.stringify({ fast: 7, slow: 21 }), NOW, NOW);
  return Number(info.lastInsertRowid);
}

function insertJob(
  d: Database.Database,
  revisionId: number,
  runKey = "rk-20261218-scan-research",
  attempt = 0,
): number {
  const info = d
    .prepare(
      `INSERT INTO job
         (run_key, attempt, market_date, job_type, scope, strategy_revision_id, snapshot_id, rule_digest, created_at)
       VALUES (?, ?, '2026-12-18', 'scan', 'research', ?, 'S-demo', 'rules-v1', ?)`,
    )
    .run(runKey, attempt, revisionId, NOW);
  return Number(info.lastInsertRowid);
}

// ---------------------------------------------------------------------------
// 1. 结构：六表 / 字段 / 索引 / 唯一 / 外键 / 对账 CHECK
// ---------------------------------------------------------------------------

test("v9 迁移：目标版本 9，六张新表字段/索引/唯一约束/外键/对账 CHECK 齐全", () => {
  withTemp("mig-v9-schema-", ({ file }) => {
    const d = openDbFile(file);
    runMigrations(d);

assert.ok(TARGET_SCHEMA_VERSION >= 13, "T05-C→T06-A 批内演进：TARGET_SCHEMA_VERSION 历次 8→9→10→11→12→13 均在案，版本号只增不减（13=T06-A 快照/事件账）");
  assert.ok(TARGET_SCHEMA_VERSION >= 16, "T05-C→T06-A→T10 批内演进：TARGET_SCHEMA_VERSION 历次 8→9→10→11→12→13→14 均在案，版本号只增不减（13=T06-A 快照/事件账，14=T12 observation，15=T10 跟踪批次引用），16=S2-T07 统一撮合引擎五表（run/fill_event/equity/cost_rule/rules_version）" + "；T08 起演进 17（验证框架 protocol/validation 表；版本只增不减）");    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);

    const tables = schemaRows(d)
      .filter((r) => r.type === "table")
      .map((r) => r.name);
    for (const t of [...OLD_TABLES, ...V9_TABLES]) {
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

    // 唯一约束：job(runKey, attempt) / outbox(eventId) / strategy_revision(name, paramsVersion)
    const jobUnique = uniqueIndexColumns(d, "job");
    assert.ok(
      jobUnique.some((cols) => cols.length === 2 && cols[0] === "run_key" && cols[1] === "attempt"),
      `job 应有 UNIQUE(run_key, attempt)，实际 ${JSON.stringify(jobUnique)}`,
    );
    const outboxUnique = uniqueIndexColumns(d, "outbox");
    assert.ok(outboxUnique.some((cols) => cols.length === 1 && cols[0] === "event_id"));
    const revUnique = uniqueIndexColumns(d, "strategy_revision");
    assert.ok(
      revUnique.some((cols) => cols.length === 2 && cols[0] === "name" && cols[1] === "params_version"),
      "strategy_revision 应有 UNIQUE(name, params_version)",
    );
    // 旧行 legacy 每策略最多一条（partial unique index，SQL 里带 WHERE legacy = 1）
    const legacyIdx = schemaRows(d).find((r) => r.name === "idx_strategy_revision_legacy_unique");
    assert.ok(legacyIdx?.sql && /WHERE\s+legacy\s*=\s*1/i.test(legacyIdx.sql), "legacy 唯一索引必须是部分索引");

    // 外键声明（PRAGMA foreign_key_list）
    const fkOf = (table: string) =>
      (d.pragma(`foreign_key_list("${table}")`) as { table: string; from: string }[]).map(
        (f) => `${f.from}->${f.table}`,
      );
    assert.ok(fkOf("job").includes("strategy_revision_id->strategy_revision"));
    assert.ok(fkOf("job").includes("parent_job_id->job"));
    assert.ok(fkOf("signal_event").includes("job_id->job"));
    assert.ok(fkOf("decision").includes("signal_id->signal_event"));
    assert.ok(fkOf("exit_obligation").includes("strategy_revision_id->strategy_revision"));
    assert.ok(fkOf("exit_obligation").includes("signal_id->signal_event"));

    // 唯一(en)行为
    const revId = insertRevision(d);
    const jobId = insertJob(d, revId);
    assert.throws(() => insertJob(d, revId), /UNIQUE|constraint/i, "同 (run_key, attempt) 必须拒绝");
    const job2 = insertJob(d, revId, undefined, 1);
    assert.notEqual(job2, jobId, "新 attempt 允许独立行");

    // 对账 CHECK：planned = excluded + evaluated + missing + failed
    assert.throws(
      () =>
        d
          .prepare(
            `UPDATE job SET count_planned = 6, count_excluded = 1, count_evaluated = 2,
                            count_missing = 1, count_failed = 1 WHERE id = ?`,
          )
          .run(jobId),
      /CHECK|constraint/i,
      "对账不等必须被 CHECK 拒绝",
    );
    d
      .prepare(
        `UPDATE job SET count_planned = 5, count_excluded = 1, count_evaluated = 2,
                        count_missing = 1, count_failed = 1 WHERE id = ?`,
      )
      .run(jobId);

    // 事件 1:N 决策；FK 生效
    const ev = d
      .prepare(
        `INSERT INTO signal_event (job_id, seq, code, strategy, revision_id, event_type, outcome, judgement, reason, raw_event_json, created_at)
         VALUES (?, 1, 'SH510500', 'ma_cross', ?, 'candidate', 'evaluated', 'buy', '均线金叉', '{}', ?)`,
      )
      .run(jobId, revId, NOW);
    const signalId = Number(ev.lastInsertRowid);
    d.prepare(
      `INSERT INTO decision (signal_id, policy_id, validation_id, risk_flags, allowed, reasons, exit_pending, decided_at)
       VALUES (?, 'risk-v1', 'V18', '[]', 1, '[]', 0, ?)`,
    ).run(signalId, NOW);
    assert.throws(
      () =>
        d
          .prepare(
            `INSERT INTO signal_event (job_id, seq, code, strategy, event_type, outcome, created_at)
             VALUES (999999, 1, 'X', 'Y', 'candidate', 'evaluated', ?)`,
          )
          .run(NOW),
      /FOREIGN KEY|constraint/i,
      "signal_event.job_id 外键必须生效",
    );
    assert.throws(
      () =>
        d
          .prepare(
            `INSERT INTO decision (signal_id, policy_id, allowed, decided_at) VALUES (999999, 'p', 1, ?)`,
          )
          .run(NOW),
      /FOREIGN KEY|constraint/i,
    );
    assert.throws(
      () =>
        d
          .prepare(
            `INSERT INTO decision (signal_id, policy_id, allowed, decided_at) VALUES (?, 'p', 2, ?)`,
          )
          .run(signalId, NOW),
      /CHECK|constraint/i,
      "allowed 只允许 0/1",
    );

    // outbox 唯一(eventId)
    const insOutbox = d.prepare(
      `INSERT INTO outbox (event_id, topic, payload_json, created_at) VALUES (?, 'notify', '{}', ?)`,
    );
    insOutbox.run("evt-1", NOW);
    assert.throws(() => insOutbox.run("evt-1", NOW), /UNIQUE|constraint/i);

    // exit_obligation 关联原始版本
    d.prepare(
      `INSERT INTO exit_obligation (signal_id, strategy_revision_id, job_id, code, strategy, reason, created_at)
       VALUES (?, ?, ?, 'SH510500', 'ma_cross', 'paused 保留离场', ?)`,
    ).run(signalId, revId, jobId, NOW);

    assert.ok(integrityOk(d));
    assert.deepEqual(foreignKeyViolations(d), []);
    d.close();
  });
});

// ---------------------------------------------------------------------------
// 2. 旧表结构零变化
// ---------------------------------------------------------------------------

test("v9 迁移：既有九表结构在 v9 内零变化（后续批内演进只增不改：v14 追加列见 T10）", () => {
  withTemp("mig-v9-oldschema-", ({ file }) => {
    buildV8(file, (d) => seedFixture(d, "normal"));
    const pre = openDbFile(file);
    const preSchema = oldSchemaRows(pre);
    const preColumns = Object.fromEntries(OLD_TABLES.map((t) => [t, columnsOf(pre, t)]));
    pre.close();

    // 只迁到 v9（后续批次 v10..v14 各自批内演进；本用例锁定 v9 迁移自身零改动旧表）
    const d = openDbFile(file);
    runMigrations(d, { targetVersion: 9 });
    d.close();

    const post = openDbFile(file);
    assert.equal(Number(post.pragma("user_version", { simple: true })), 9, "前置：已完成 v9 迁移");
    assert.deepEqual(oldSchemaRows(post), preSchema, "v9 不得改动旧表/旧索引的建表 SQL");
    for (const t of OLD_TABLES) {
      assert.deepEqual(columnsOf(post, t), preColumns[t], `${t} 列定义/顺序必须不变`);
    }
    post.close();
  });
});

// ---------------------------------------------------------------------------
// 3. 幂等：正常库复跑无变化；崩溃重试路径（对象已在、版本回拨）不重复导入
// ---------------------------------------------------------------------------

test("v9 幂等：正常库首跑 → 复跑零变化（表/行/结构/版本全一致）", () => {
  withTemp("mig-v9-idempotent-", ({ file }) => {
    buildV8(file, (d) => seedFixture(d, "normal"));
    migrateFull(file);

    const d = openDbFile(file);
    const first = fullState(d);
    const firstDigest = stateDigest(d);
    assert.equal(first.userVersion, TARGET_SCHEMA_VERSION);
    const revisionsBefore = tableCount(d, "strategy_revision");

    runMigrations(d); // 同连接复跑
    assert.deepEqual(fullState(d), first, "复跑必须无任何变化");
    assert.equal(stateDigest(d), firstDigest);
    assert.equal(tableCount(d, "strategy_revision"), revisionsBefore);
    d.close();

    // 模拟服务重启：关库重开再迁移
    migrateFull(file);
    const again = openDbFile(file);
    assert.deepEqual(fullState(again), first);
    again.close();
  });
});

test("v9 幂等：v9 对象已存在但 user_version 回拨 8（崩溃重试）→ 不重复导入 legacy 行", () => {
  withTemp("mig-v9-replay-", ({ file }) => {
    buildV8(file, (d) => seedFixture(d, "normal"));
    migrateFull(file);

    const d = openDbFile(file);
    const before = fullState(d);
    const legacyBefore = Number(
      (
        d.prepare(`SELECT COUNT(*) AS n FROM strategy_revision WHERE legacy = 1`).get() as {
          n: number;
        }
      ).n,
    );
    assert.ok(legacyBefore > 0, "前置：首跑应导入 legacy 行");

    // 暴露非幂等风险的路径：事务外实现若在未推进 user_version 时崩溃，
    // 重试会二次执行 legacy 导入 → 重复行。这里强制复现该状态。
    d.pragma("user_version = 8");
    runMigrations(d);

    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    assert.deepEqual(fullState(d), before, "崩溃重试不得产生任何数据/结构变化");
    const legacyAfter = Number(
      (
        d.prepare(`SELECT COUNT(*) AS n FROM strategy_revision WHERE legacy = 1`).get() as {
          n: number;
        }
      ).n,
    );
    assert.equal(legacyAfter, legacyBefore, "legacy 行不得重复导入");
    d.close();
  });
});

// ---------------------------------------------------------------------------
// 4. 原子回滚：两个失败点，表结构/版本零残留
// ---------------------------------------------------------------------------

test("v9 原子回滚：建表中途失败（列冲突）→ user_version 停 8 且新表零残留", () => {
  withTemp("mig-v9-rollback-ddl-", ({ file }) => {
    buildV8(file, (d) => seedFixture(d, "normal"));
    const d = openDbFile(file);

    // 人为制造中途失败：同名 signal_event 存在但缺 job_id 列，
    // 使随后的 CREATE INDEX ... (job_id) 失败；此前已建的 strategy_revision/job 必须一并回滚。
    d.exec(`CREATE TABLE signal_event (id INTEGER PRIMARY KEY, payload TEXT);`);

    assert.throws(() => runMigrations(d), /job_id|no such column/i, "迁移必须在建索引阶段失败");
    assert.equal(Number(d.pragma("user_version", { simple: true })), 8, "失败后 user_version 不得推进");

    const tables = schemaRows(d)
      .filter((r) => r.type === "table")
      .map((r) => r.name);
    for (const t of ["strategy_revision", "job", "decision", "exit_obligation", "outbox"]) {
      assert.ok(!tables.includes(t), `失败回滚后不得残留表 ${t}`);
    }
    // 人为预置的冲突表保持原样，不被迁移“修补”
    assert.deepEqual(columnsOf(d, "signal_event"), ["id", "payload"]);
    assert.ok(!indexNames(d).includes("idx_signal_event_job_pair"), "不得残留半建索引");
    assert.deepEqual(foreignKeyViolations(d), []);
    assert.ok(integrityOk(d));

    // 清障后重跑可成功（证明失败未污染后续迁移）
    d.exec(`DROP TABLE signal_event;`);
    runMigrations(d);
    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    const tables2 = schemaRows(d)
      .filter((r) => r.type === "table")
      .map((r) => r.name);
    for (const t of V9_TABLES) assert.ok(tables2.includes(t), `清障重跑后应有表 ${t}`);
    assert.ok(integrityOk(d));
    d.close();
  });
});

test("v9 原子回滚：legacy 导入阶段失败 → 已建全部新表回滚且版本不推进", () => {
  withTemp("mig-v9-rollback-import-", ({ file }) => {
    buildV8(file, (d) => seedFixture(d, "normal"));
    const d = openDbFile(file);

    // 预置缺列的同名 strategy_revision：建表被跳过、索引可建、其余表可建，
    // 但在最后 legacy 导入时因缺 strategy_version 列失败 —— 覆盖 DDL 之后的失败点。
    d.exec(
      `CREATE TABLE strategy_revision (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         name TEXT NOT NULL,
         params_version INTEGER,
         params_json TEXT,
         created_at TEXT NOT NULL
       );`,
    );

    assert.throws(() => runMigrations(d), /strategy_version|no such column/i, "迁移必须在 legacy 导入阶段失败");
    assert.equal(Number(d.pragma("user_version", { simple: true })), 8);
    const tables = schemaRows(d)
      .filter((r) => r.type === "table")
      .map((r) => r.name);
    for (const t of ["job", "signal_event", "decision", "exit_obligation", "outbox"]) {
      assert.ok(!tables.includes(t), `DDL 阶段已建的表必须随事务回滚：${t}`);
    }
    // 预置冲突表保持空表原态；事务内为它建的索引也应回滚
    assert.equal(tableCount(d, "strategy_revision"), 0);
    assert.ok(!indexNames(d).includes("idx_strategy_revision_strategy"));
    assert.ok(integrityOk(d));

    d.exec(`DROP TABLE strategy_revision;`);
    runMigrations(d);
    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    const n = tableCount(d, "strategy_revision");
    const strategies = tableCount(d, "strategies");
    assert.equal(n, strategies, "清障重跑后每策略恰一条 legacy 修订");
    d.close();
  });
});

// ---------------------------------------------------------------------------
// 5. legacy 导入：标识 + 参数版本定位规则
// ---------------------------------------------------------------------------

test("v9 legacy 导入：旧行带 legacy 标识，能定位种子版本=1，否则 params_version=NULL", () => {
  withTemp("mig-v9-legacy-", ({ file }) => {
    buildV8(file, (d) => {
      seedFixture(d, "normal"); // ma_cross 种子参数；breakout 已改为 lookback=10 且 params_version=2
      // 额外旧形态行：NULL 参数 / 坏 JSON / 非内置策略名（即使参数值像种子也不能定位）
      d.prepare(`INSERT INTO strategies (name, enabled, params_json, created_at, updated_at) VALUES (?, 1, NULL, ?, ?)`)
        .run("alpha_null", NOW, NOW);
      d.prepare(`INSERT INTO strategies (name, enabled, params_json, created_at, updated_at) VALUES (?, 1, ?, ?, ?)`)
        .run("alpha_bad", "{bad json", NOW, NOW);
      d.prepare(`INSERT INTO strategies (name, enabled, params_json, created_at, updated_at) VALUES (?, 1, ?, ?, ?)`)
        .run("alpha_lookalike", JSON.stringify({ fast: 5, slow: 20 }), NOW, NOW);
    });

    migrateFull(file);
    const d = openDbFile(file);

    const totalStrategies = tableCount(d, "strategies");
    const strategyCreatedAt = new Map(
      (
        d.prepare("SELECT name, created_at FROM strategies").all() as {
          name: string;
          created_at: string;
        }[]
      ).map((r) => [r.name, r.created_at]),
    );
    const revisions = d
      .prepare(
        `SELECT name, strategy_version, params_version, params_json, status, source, legacy, created_at
         FROM strategy_revision ORDER BY name`,
      )
      .all() as {
      name: string;
      strategy_version: string;
      params_version: number | null;
      params_json: string | null;
      status: string;
      source: string;
      legacy: number;
      created_at: string;
    }[];
    assert.equal(revisions.length, totalStrategies, "每条 v8 策略旧行必须恰好导入一条修订");
    for (const r of revisions) {
      assert.equal(r.legacy, 1, `${r.name} 必须带 legacy 标识`);
      assert.equal(r.source, "legacy");
      assert.equal(r.strategy_version, "v1");
      assert.equal(
        r.created_at,
        strategyCreatedAt.get(r.name),
        `${r.name} legacy 修订必须保留旧行原始 created_at`,
      );
    }
    const byName = new Map(revisions.map((r) => [r.name, r]));
    // 种子参数可定位：ma_cross {fast:5,slow:20} = v4 seed，params_version=1
    assert.equal(byName.get("ma_cross")?.params_version, 1, "种子参数应定位到 params_version=1");
    assert.deepEqual(JSON.parse(byName.get("ma_cross")!.params_json!), { fast: 5, slow: 20 });
    // 用户改参不可定位
    assert.equal(byName.get("breakout")?.params_version, null, "改参行无法定位 → NULL");
    assert.deepEqual(JSON.parse(byName.get("breakout")!.params_json!), { lookback: 10, slow: 20 });
    // NULL / 坏 JSON / 非内置策略 → NULL，且原始值不改写
    assert.equal(byName.get("alpha_null")?.params_version, null);
    assert.equal(byName.get("alpha_null")?.params_json, null);
    assert.equal(byName.get("alpha_bad")?.params_version, null);
    assert.equal(byName.get("alpha_bad")?.params_json, "{bad json", "坏 JSON 原样保留，不静默改写");
    assert.equal(byName.get("alpha_lookalike")?.params_version, null, "非内置策略不得套用内置种子版本");

    // 唯一约束：同 (name, paramsVersion) 拒绝；legacy 每策略仅一条
    assert.throws(() =>
      d
        .prepare(
          `INSERT INTO strategy_revision (name, params_version, params_json, status, source, legacy, created_at, imported_at)
           VALUES ('ma_cross', 1, '{}', 'active', 'registry', 0, ?, ?)`,
        )
        .run(NOW, NOW),
    );
    assert.throws(() =>
      d
        .prepare(
          `INSERT INTO strategy_revision (name, params_version, params_json, status, source, legacy, created_at, imported_at)
           VALUES ('ma_cross', NULL, '{}', 'active', 'legacy', 1, ?, ?)`,
        )
        .run(NOW, NOW),
    );
    d.close();
  });
});

// ---------------------------------------------------------------------------
// 6. 旧版应用读兼容
// ---------------------------------------------------------------------------

test("v9 兼容：旧版应用在 v9 库上读旧表/旧列结果与升级前逐行一致，旧写路径仍可用（v9 内零变化；v14 追加列见 T10）", () => {
  withTemp("mig-v9-compat-", ({ file }) => {
    buildV8(file, (d) => seedFixture(d, "normal"));
    const pre = openDbFile(file);
    const preRows = oldTableRows(pre);
    const preColumns = Object.fromEntries(OLD_TABLES.map((t) => [t, columnsOf(pre, t)]));
    const preStrategies = pre
      .prepare("SELECT name, enabled, params_json, created_at, updated_at FROM strategies ORDER BY name")
      .all();
    pre.close();

    // 只迁到 v9（后续批次 v10..v14 批内演进；旧列显式 SELECT/INSERT 兼容由本用例锁定）
    const d = openDbFile(file);
    runMigrations(d, { targetVersion: 9 });
    assert.equal(Number(d.pragma("user_version", { simple: true })), 9, "前置：已完成 v9 迁移");

    // 旧表列集合/顺序不变（旧版应用 SELECT 显式列与 INSERT 旧列均不受影响）
    for (const t of OLD_TABLES) {
      assert.deepEqual(columnsOf(d, t), preColumns[t], `${t} 列集合不得变化`);
    }

    // 旧模块实际使用的列/查询（strategies.ts / positions.ts / watchlist.ts / scan.ts 等）
    const strategiesRows = d
      .prepare("SELECT name, enabled, params_json, created_at, updated_at FROM strategies ORDER BY name")
      .all();
    assert.deepEqual(strategiesRows, preStrategies);
    assert.deepEqual(
      d.prepare("SELECT * FROM positions ORDER BY rowid").all(),
      preRows.positions,
    );
    assert.deepEqual(
      d.prepare("SELECT * FROM scan_results ORDER BY rowid").all(),
      preRows.scan_results,
    );
    assert.deepEqual(
      d.prepare("SELECT * FROM signal_tracker ORDER BY rowid").all(),
      preRows.signal_tracker,
    );
    assert.deepEqual(
      d.prepare("SELECT * FROM push_messages ORDER BY rowid").all(),
      preRows.push_messages,
    );

    // 旧路径写：持仓增改、策略启停（v4 列）仍成功；迁移复跑不覆盖用户改动
    d.prepare(
      `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
       VALUES ('SH600000', '浦发银行', 100, 7.5, '2026-12-18', '旧路径写入', ?, ?)`,
    ).run(NOW, NOW);
    d.prepare(`UPDATE strategies SET enabled = 0, status = 'paused', updated_at = ? WHERE name = 'breakout'`).run(NOW);
    runMigrations(d);
    assert.equal(tableCount(d, "positions"), 3, "旧写入不得被重复迁移抹掉");
    const breakout = d.prepare("SELECT enabled, status FROM strategies WHERE name = 'breakout'").get() as {
      enabled: number;
      status: string;
    };
    assert.equal(breakout.enabled, 0);
    assert.equal(breakout.status, "paused");

    assert.ok(integrityOk(d));
    assert.deepEqual(foreignKeyViolations(d), []);
    d.close();
  });
});

// ---------------------------------------------------------------------------
// 7. T04 v10：decision.signal_id 放宽可空 + source 列（批内设计裁定，主管批准）
// ---------------------------------------------------------------------------

test("v10 升级：v9 库 → v10，decision 存量行保留、signal_id 语义放宽、source 列新增（幂等复跑）", () => {
  withTemp("mig-v10-upgrade-", ({ file }) => {
    // 构造 v9 库：先跑 v1..v9，写一行带 signal_event 关联的 decision + 一行无关联不可落（v9 NOT NULL 语义下只能挂事件）
    const pre = openDbFile(file);
    runMigrations(pre, { targetVersion: 9 });
    assert.equal(Number(pre.pragma("user_version", { simple: true })), 9, "前置：v9 库构造完成");

    // v9 语义预演：signal_event + decision 各一行（关联决策）
    // v9 语义预演：signal_event + decision 各一行（关联决策）。strategy_revision/job
    // 由 v9 legacy 导入已建（ma_cross/breakout），这里取其 id 挂 job/signal_event。
    const rev = pre.prepare("SELECT id FROM strategy_revision WHERE name = 'ma_cross' LIMIT 1").get() as { id: number };
    pre.exec(`
      INSERT INTO job (id, run_key, attempt, state, market_date, job_type, scope, strategy_revision_id, snapshot_id, rule_digest, created_at)
      VALUES (1, 'rk', 0, 'succeeded', '2026-12-18', 'scan', 'full', ${rev.id}, 'snap', 'dig', '${NOW}');
      INSERT INTO signal_event (id, job_id, seq, code, strategy, revision_id, event_type, outcome, judgement, raw_event_json, created_at)
      VALUES (1, 1, 0, 'SH600519', 'ma_cross', ${rev.id}, 'candidate', 'evaluated', 'buy', '{}', '${NOW}');
      INSERT INTO decision (id, signal_id, policy_id, validation_id, risk_flags, allowed, reasons, exit_pending, decided_at, trace_id)
      VALUES (7, 1, 'risk-rules:abc', NULL, '[]', 0, '["validationId 缺失"]', 0, '${NOW}', 't');
    `);
    pre.close();

    // 升级到 v10（默认 target）
    const d = openDbFile(file);
    runMigrations(d);
    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION, "版本推进到 TARGET（10）");

    // 存量行零丢失（id/policy/allowed/reasons 原样；signal_id 关联不破坏）
    const row = d.prepare("SELECT * FROM decision WHERE id = 7").get() as {
      id: number; signal_id: number | null; policy_id: string; allowed: number; reasons: string; exit_pending: number; source: string | null;
    };
    assert.ok(row, "decision 存量行保留");
    assert.equal(row.signal_id, 1, "存量 signal_id 关联不破坏");
    assert.equal(row.policy_id, "risk-rules:abc");
    assert.equal(row.allowed, 0);
    assert.equal(row.reasons, '["validationId 缺失"]');
    assert.equal(row.source, null, "存量行 source=NULL（出口维度为新增语义）");

    // 新语义：signal_id 可空——出口级决策（无 signal_event）可落库（C04 待办可查）
    d.prepare(
      `INSERT INTO decision (signal_id, policy_id, validation_id, risk_flags, allowed, reasons, exit_pending, decided_at, trace_id, source)
       VALUES (NULL, 'risk-rules:xyz', NULL, '[]', 0, '["规则读取失败"]', 0, ?, 't2', 'advice')`,
    ).run(NOW);
    const exitRow = d.prepare("SELECT id, signal_id, source FROM decision WHERE signal_id IS NULL").get() as {
      id: number; signal_id: null; source: string;
    };
    assert.ok(exitRow, "signal_id 可空：出口级决策可落库（v9 下被 NOT NULL 拒绝）");
    assert.equal(exitRow.source, "advice", "source 出口维度审计");

    // source NOT NULL 语义不设：存量行 NULL 合法；查询按 source 过滤
    const bySource = d.prepare("SELECT COUNT(*) AS n FROM decision WHERE source = 'advice'").get() as { n: number };
    assert.equal(bySource.n, 1);

    // 复跑幂等：结构/行数/版本零变化
    const before = fullState(d);
    runMigrations(d);
    assert.equal(fullState(d).userVersion, TARGET_SCHEMA_VERSION);
    assert.deepEqual(fullState(d).schema, before.schema, "复跑 schema 零变化");
    assert.deepEqual(fullState(d).data, before.data, "复跑数据零变化");

    // signal_event 关联完整性：外键检查通过
    assert.deepEqual(foreignKeyViolations(d), []);
    assert.ok(integrityOk(d));
    d.close();
  });
});
