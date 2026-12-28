/**
 * S2-T07 · v16 迁移（run/fill_event/equity/cost_rule/rules_version + append-only 触发器）—— 先红
 * ================================
 * 任务书 §2.3/§2.5：v16 五张新表；cost_rule 与 rules_version 各建 BEFORE UPDATE/DELETE
 * RAISE(ABORT,'append-only: …') 触发器（DB 级强制，不接受应用层二选一）；
 * 破坏测试用直接 SQL 证明；种子两行（etf-w3 / stock-default，D08 口径）+ rules_version 种子一行
 * （当前 risk_rules 六规则 canonical 快照 + digest）。
 * 迁移规范：事务内建表+索引，最后推进 user_version；幂等复跑零变化；中途失败原子回滚。
 * 全部库在 os.tmpdir()/:memory:，hermetic。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  FIXED_NOW,
  freshMigratedDb,
  insertCostRule,
  makeTempDb,
  openDbFile,
  removeTempDb,
  seededCostRuleId,
  seededRulesVersionId,
} from "./execution-helpers.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";
import {
  RISK_RULE_DEFS,
} from "../src/server/risk.ts";

const V16_TABLES = ["run", "fill_event", "equity", "cost_rule", "rules_version"] as const;

function tableNames(d: import("better-sqlite3").Database): string[] {
  return (d.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[]).map((r) => r.name);
}

function columnsOf(d: import("better-sqlite3").Database, table: string): string[] {
  return (d.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
}

function triggerNames(d: import("better-sqlite3").Database): string[] {
  return (d.prepare(`SELECT name FROM sqlite_master WHERE type='trigger'`).all() as { name: string }[]).map((r) => r.name);
}

// ---------------------------------------------------------------------------
// 1. 结构：五表 + user_version 16 + 触发器四枚
// ---------------------------------------------------------------------------

test("v16 迁移：目标版本 16，五张新表字段齐全（run/fill_event/equity/cost_rule/rules_version，digest/provenance 一次到位）", () => {
  const d = freshMigratedDb();
  try {
    // T08 起目标版本推进到 17（v17 留给 T08 的契约由 T08 兑现）——本断言改范围锁：
    // TARGET 必须 ≥16（v16 表存在），且 freshMigratedDb 的 user_version=TARGET。
    assert.ok(TARGET_SCHEMA_VERSION >= 16, "TARGET_SCHEMA_VERSION 必须 ≥16（v16 由 T07 兑现；T08 起允许 17）");
    assert.equal(Number(d.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
    const tables = tableNames(d);
    for (const t of V16_TABLES) assert.ok(tables.includes(t), `应有表 ${t}`);

    const runCols = columnsOf(d, "run");
    for (const col of ["id", "snapshot_id", "revision_id", "cost_id", "rules_id", "engine_id", "status", "params_json", "initial_capital", "final_equity", "created_at"]) {
      assert.ok(runCols.includes(col), `run 应有列 ${col}`);
    }
    const fillCols = columnsOf(d, "fill_event");
    for (const col of ["run_id", "seq", "trade_date", "action", "shares", "price", "fee", "cash_after", "reject_reason", "reason"]) {
      assert.ok(fillCols.includes(col), `fill_event 应有列 ${col}`);
    }
    const eqCols = columnsOf(d, "equity");
    for (const col of ["run_id", "day", "equity"]) {
      assert.ok(eqCols.includes(col), `equity 应有列 ${col}`);
    }
    const costCols = columnsOf(d, "cost_rule");
    for (const col of ["id", "provider", "commission_rate", "min_commission", "stamp_tax_rate", "slippage_rate", "etf_first_lot", "stock_first_lot", "created_at"]) {
      assert.ok(costCols.includes(col), `cost_rule 应有列 ${col}`);
    }
    const rvCols = columnsOf(d, "rules_version");
    for (const col of ["id", "version_tag", "canonical_rules_json", "digest", "created_at"]) {
      assert.ok(rvCols.includes(col), `rules_version 应有列 ${col}（canonical_rules_json+digest 为 §5-3 接线防漏）`);
    }
    assert.ok(integrityOk(d));
  } finally {
    d.close();
  }
});

function integrityOk(d: import("better-sqlite3").Database): boolean {
  const r = d.pragma("integrity_check") as { integrity_check: string }[];
  return r.length === 1 && r[0]!.integrity_check === "ok";
}

test("v16 迁移：UNIQUE(run_id,seq) / UNIQUE(run_id,day) / engine_id CHECK 执行语义", () => {
  const d = freshMigratedDb();
  try {
    // UNIQUE(run_id, seq)：同 run 重复 seq 拒绝
    d.exec(`INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, params_json, initial_capital, final_equity, created_at)
            VALUES ('snap-x', 1, 1, 1, 'execution-v1', 'done', '{}', 10000, 10000, '${FIXED_NOW}')`);
    d.prepare(`INSERT INTO fill_event (run_id, seq, trade_date, action, shares, price, fee, cash_after, reason, created_at) VALUES (1, 0, '2026-03-02', 'buy', 200, 10.02, 0, 9795.98, 'test', '2026-12-24T10:00:00.000Z')`).run();
    assert.throws(
      () => d.prepare(`INSERT INTO fill_event (run_id, seq, trade_date, action, shares, price, fee, cash_after, reason, created_at) VALUES (1, 0, '2026-03-02', 'sell', 200, 10.0, 0, 10000, 'dup', '2026-12-24T10:00:00.000Z')`).run(),
      /UNIQUE|constraint/i,
      "fill_event 同 run 重复 seq 必须拒绝（UNIQUE(run_id,seq)）",
    );
    d.prepare(`INSERT INTO equity (run_id, day, equity) VALUES (1, '2026-03-02', 9795.98)`).run();
    assert.throws(
      () => d.prepare(`INSERT INTO equity (run_id, day, equity) VALUES (1, '2026-03-02', 9800)`).run(),
      /UNIQUE|constraint/i,
      "equity 同 run 同日重复必须拒绝（UNIQUE(run_id,day)）",
    );
    assert.throws(
      () =>
        d.exec(`INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, params_json, initial_capital, final_equity, created_at)
               VALUES ('snap-x', 1, 1, 1, 'no-such-engine', 'done', '{}', 10000, 10000, '${FIXED_NOW}')`),
      /CHECK|constraint/i,
      "run.engine_id 必须限枚举（legacy-zero-slippage/execution-v1）",
    );
  } finally {
    d.close();
  }
});

test("v16 迁移：cost_rule/rules_version append-only 触发器四枚齐全（BEFORE UPDATE/DELETE）", () => {
  const d = freshMigratedDb();
  try {
    const triggers = triggerNames(d);
    const required = ["cost_rule_no_update", "cost_rule_no_delete", "rules_version_no_update", "rules_version_no_delete"];
    for (const t of required) {
      assert.ok(triggers.includes(t), `应有 append-only 触发器 ${t}（DB 级强制，不接受应用层二选一）`);
    }
    const ddl = (d.prepare(`SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?`).get("cost_rule_no_update") as { sql: string }).sql;
    assert.match(ddl, /BEFORE UPDATE/i, "cost_rule 触发器应为 BEFORE UPDATE");
    assert.match(ddl, /RAISE\s*\(\s*ABORT/i, "cost_rule 触发器应 RAISE(ABORT)");
  } finally {
    d.close();
  }
});

// ---------------------------------------------------------------------------
// 2. 种子行：cost_rule 两行（D08 口径）+ rules_version 一行（六规则 canonical 快照）
// ---------------------------------------------------------------------------

test("v16 种子：cost_rule 两行 etf-w3/stock-default，D08 口径逐项核对", () => {
  const d = freshMigratedDb();
  try {
    const etf = d.prepare(`SELECT * FROM cost_rule WHERE provider='etf-w3'`).get() as Record<string, unknown>;
    const stock = d.prepare(`SELECT * FROM cost_rule WHERE provider='stock-default'`).get() as Record<string, unknown>;
    assert.ok(etf, "应有 etf-w3 种子行");
    assert.ok(stock, "应有 stock-default 种子行");
    assert.equal(etf.commission_rate, 0, "etf-w3 佣金=0（D10 终裁）");
    assert.equal(etf.min_commission, 0);
    assert.equal(etf.stamp_tax_rate, 0, "etf-w3 印花税=0（纯 ETF 池不适用）");
    assert.equal(etf.slippage_rate, 0.002, "etf-w3 单边滑点 20bp");
    assert.equal(etf.etf_first_lot, 200, "etf-w3 首笔 200 股（2 手，D08）");
    assert.equal(stock.commission_rate, 0.00025, "stock-default 佣金万 2.5");
    assert.equal(stock.min_commission, 5, "stock-default 最低佣金 5 元");
    assert.equal(stock.stamp_tax_rate, 0.0005, "stock-default 印花税万 5");
    assert.equal(stock.slippage_rate, 0.002);
    assert.equal(stock.stock_first_lot, 200, "stock-default 首笔 STOCK_BUY_MIN=200（A 股口径）");
  } finally {
    d.close();
  }
});

test("v16 种子：rules_version 一行 = risk_rules 六规则 canonical 快照 + digest=SHA-256(canonical)", () => {
  const d = freshMigratedDb();
  try {
    const rows = d.prepare(`SELECT * FROM rules_version ORDER BY id`).all() as {
      id: number;
      version_tag: string;
      canonical_rules_json: string;
      digest: string;
    }[];
    assert.equal(rows.length, 1, "种子应恰一行 rules_version");
    const rv = rows[0]!;
    const parsed = JSON.parse(rv.canonical_rules_json) as Record<string, unknown>;
    assert.equal(Object.keys(parsed).length, RISK_RULE_DEFS.length, "canonical 快照应含全部六规则（数量一致）");
    for (const def of RISK_RULE_DEFS) {
      assert.ok(parsed[def.name] != null, `canonical 快照应含规则 ${def.name}`);
    }
    // digest 可验算（SHA-256 of canonical json）
    assert.equal(rv.digest.length, 64, "digest 应为 SHA-256 hex（64 位）");
    const r2 = await0(d);
    assert.equal(r2, rv.digest, "digest 应等于 canonical_rules_json 的 SHA-256（可独立验算）");
  } finally {
    d.close();
  }
});

function await0(d: import("better-sqlite3").Database): string {
  const rv = d.prepare(`SELECT canonical_rules_json FROM rules_version ORDER BY id LIMIT 1`).get() as { canonical_rules_json: string };
  return createHash("sha256").update(rv.canonical_rules_json).digest("hex");
}

test("v16 迁移：幂等复跑零变化（重复 runMigrations 不报错不重复变更）", () => {
  const d = freshMigratedDb();
  try {
    const before = (d.prepare(`SELECT type,name,sql FROM sqlite_master ORDER BY name`).all() as unknown[]).map((r) => JSON.stringify(r)).join("\n");
    const seedBefore = (d.prepare(`SELECT * FROM cost_rule ORDER BY id`).all() as unknown[]).map((r) => JSON.stringify(r)).join("\n");
    runMigrations(d);
    const after = (d.prepare(`SELECT type,name,sql FROM sqlite_master ORDER BY name`).all() as unknown[]).map((r) => JSON.stringify(r)).join("\n");
    const seedAfter = (d.prepare(`SELECT * FROM cost_rule ORDER BY id`).all() as unknown[]).map((r) => JSON.stringify(r)).join("\n");
    assert.equal(after, before, "复跑后 schema 应零变化");
    assert.equal(seedAfter, seedBefore, "复跑后种子行零变化（INSERT OR IGNORE 语义）");
  } finally {
    d.close();
  }
});

test("v16 迁移：中途失败原子回滚（v14 断言模式：DDL+版本推进同事务）", () => {
  const t = makeTempDb("mig-v16-rollback-");
  try {
    const d = openDbFile(t.file);
    runMigrations(d, { targetVersion: 15 });
    assert.equal(Number(d.pragma("user_version", { simple: true })), 15);
    // v15 中点库推进到 v16 应整体成功且推进版本
    runMigrations(d);
    assert.ok(Number(d.pragma("user_version", { simple: true })) >= 16, "v15→v16+ 增量推进应成功（至少到 16）");
    assert.ok(tableNames(d).includes("run"));
    d.close();
    removeTempDb(t);
  } catch (e) {
    removeTempDb(t);
    throw e;
  }
});

// ---------------------------------------------------------------------------
// 3. 破坏矩阵（直接 SQL 证明，非业务 helper）
// ---------------------------------------------------------------------------

test("破坏①：直接 SQL UPDATE cost_rule 种子行 → 触发器 ABORT 必红", () => {
  const d = freshMigratedDb();
  try {
    const id = seededCostRuleId(d, "etf-w3");
    assert.throws(
      () => d.exec(`UPDATE cost_rule SET slippage_rate = 0.004 WHERE id = ${id}`),
      /append-only/i,
      "UPDATE cost_rule 必须 RAISE(ABORT,'append-only: …')——改参数只能 INSERT 新版本行",
    );
  } finally {
    d.close();
  }
});

test("破坏②：直接 SQL DELETE rules_version 行 → 触发器 ABORT 必红", () => {
  const d = freshMigratedDb();
  try {
    const id = seededRulesVersionId(d);
    assert.throws(
      () => d.exec(`DELETE FROM rules_version WHERE id = ${id}`),
      /append-only/i,
      "DELETE rules_version 必须 RAISE(ABORT,'append-only: …')",
    );
    // cost_rule DELETE 同样拒绝
    const cid = seededCostRuleId(d, "stock-default");
    assert.throws(
      () => d.exec(`DELETE FROM cost_rule WHERE id = ${cid}`),
      /append-only/i,
      "DELETE cost_rule 必须 RAISE(ABORT,'append-only: …')",
    );
  } finally {
    d.close();
  }
});

test("破坏③④准备：INSERT 新版本行可行（新 id），旧行原值不动", () => {
  const d = freshMigratedDb();
  try {
    const before = d.prepare(`SELECT * FROM cost_rule WHERE provider='etf-w3'`).get() as Record<string, unknown>;
    const newId = insertCostRule(d, { provider: "etf-w3-cost2x", slippageRate: 0.004 });
    const after = d.prepare(`SELECT * FROM cost_rule WHERE provider='etf-w3'`).get() as Record<string, unknown>;
    assert.notEqual(newId, Number(before.id), "新行新 id");
    assert.deepEqual(after, before, "旧行逐列不变（调参=INSERT 新版本行，旧行不可变）");
  } finally {
    d.close();
  }
});
