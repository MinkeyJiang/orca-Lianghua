/**
 * S2-T07 · 版本化引用与回读守护（execution-versioning）—— 先红
 * ================================
 * §2.3/§5-3：执行引擎读被引用 id 的那一行快照（cost_rule 行 + rules_version.canonical_rules_json），
 * 禁止回读当前 risk_rules。破坏④：INSERT 新版本行后旧 run 重放结果与调参前逐位一致。
 * 同版本判定器（§2.2-1）：信号判定只用 revisionId 锁定的 strategy_revision.params_json。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { executeRun, type ExecutionInput } from "../src/server/execution/engine.ts";
import {
  day,
  flatDays,
  freshMigratedDb,
  insertCostRule,
  insertKlines,
  seededCostRuleId,
  seededRulesVersionId,
  seedRevision,
  seedSnapshot,
  sha256Hex,
} from "./execution-helpers.ts";
import { canonicalRulesSnapshot } from "../src/server/execution/engine.ts";

function input(db: ReturnType<typeof freshMigratedDb>, o: Partial<ExecutionInput>): ExecutionInput {
  const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
  return {
    db,
    snapshotId: "snap-ver",
    revisionId: revId,
    costId: seededCostRuleId(db, "etf-w3"),
    rulesId: seededRulesVersionId(db),
    engineId: "execution-v1",
    code: "SH510300",
    strategy: "ma_cross",
    strategyParams: { fast: 2, slow: 3 },
    initialCapital: 10000,
    signalScript: { "2026-03-02": ["buy"] },
    ...o,
  };
}

test("版本化：旧 run 重放结果在 INSERT 新 cost_rule/rules_version 行后逐位一致（不被新行污染）", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-ver", "2026-03-01");
    insertKlines(db, [...flatDays("SH510300", "2026-03-01", 6, 10)]);
    const a = executeRun(input(db, {}));
    const digestA = sha256Hex({ fills: a.fills, equity: a.equity, costId: a.costId, rulesId: a.rulesId });
    // 调参 = INSERT 新版本行（新 id）：滑点翻倍的新 cost_rule + 新 rules_version
    const newCostId = insertCostRule(db, { provider: "etf-w3-cost2x", slippageRate: 0.004 });
    assert.notEqual(newCostId, a.costId);
    // 旧行重放（仍引用旧 costId/rulesId）→ 结果必须与调参前逐位一致
    const b = executeRun(input(db, {}));
    const digestB = sha256Hex({ fills: b.fills, equity: b.equity, costId: b.costId, rulesId: b.rulesId });
    assert.equal(digestB, digestA, "INSERT 新版本行后旧 run 重放（引用旧 id）结果必须逐位一致");
    assert.equal(b.costId, a.costId, "重放引用不变");
  } finally {
    db.close();
  }
});

test("版本化：新 run 引用新 costId → 成交价反映新滑点 40bp（10 元买 10.04，与主判定 10.02 区分）", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-ver", "2026-03-01");
    insertKlines(db, [...flatDays("SH510300", "2026-03-01", 3, 10)]);
    const newCostId = insertCostRule(db, { provider: "etf-w3-cost2x", slippageRate: 0.004 });
    const res = executeRun(input(db, { costId: newCostId }));
    const buy = res.fills.find((f) => f.action === "buy" && !f.rejectReason)!;
    assert.equal(buy.price, 10.04, "敏感性版本（40bp）成交价=10×(1+0.004)=10.04——验收必须断言价格确实变化");
    assert.equal(buy.fee, 0);
  } finally {
    db.close();
  }
});

test("回读守护：rules_version.canonical_rules_json 快照驱动（改 risk_rules 当前表不影响旧 run 重放）", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-ver", "2026-03-01");
    insertKlines(db, [...flatDays("SH510300", "2026-03-01", 25, 10)]);
    // strategies 表登记同 paramsVersion（否则 VERSION_CHANGED 前置拒绝）
    db.prepare(
      `INSERT OR IGNORE INTO strategies (name, enabled, params_json, created_at, updated_at, params_version) VALUES ('ma_cross', 1, '{"fast":2,"slow":3}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)`,
    ).run();
    const a = executeRun(input(db, {}));
    const digestA = sha256Hex({ fills: a.fills, equity: a.equity });
    // 直接改当前 risk_rules（max_monthly_trades limit 20→3）：若引擎回读当前表 → 月频触顶 → 重放变化 → 红
    db.prepare(`UPDATE risk_rules SET params_json='{"limit":3}' WHERE name='max_monthly_trades'`).run();
    const b = executeRun(input(db, {}));
    const digestB = sha256Hex({ fills: b.fills, equity: b.equity });
    assert.equal(digestB, digestA, "引擎读 rules_version 快照（禁止回读当前 risk_rules）——回读实现此处必红");
    // 反向证明快照驱动：INSERT 新 rules_version（月频 limit=3）→ 新 run 引用新 rulesId → 月频生效。
    // 快照格式 {name:{enabled,params}}；引擎读 canonical 快照的 max_monthly_trades.params.limit。
    const snapshot = canonicalRulesSnapshot(db, { max_monthly_trades: { enabled: true, params: { limit: 3 } } });
    const ins = db
      .prepare(`INSERT INTO rules_version (version_tag, canonical_rules_json, digest, created_at) VALUES ('v2-cap3', ?, ?, ?)`)
      .run(snapshot.canonicalJson, snapshot.digest, "2026-12-24T10:00:00.000Z");
    const newRulesId = Number(ins.lastInsertRowid);
    // 25 天隔日买/卖：limit=3 快照下第 4 回合买入必须触顶（引擎读被引用快照，非当前 risk_rules=20）
    const cap3Script: Record<string, ("buy" | "exit")[]> = {};
    for (let i = 1; i <= 25; i++) cap3Script[`2026-03-${String(i).padStart(2, "0")}`] = i % 2 === 1 ? ["buy"] : ["exit"];
    const c = executeRun(input(db, { rulesId: newRulesId, signalScript: cap3Script }));
    assert.ok(c.fills.some((f) => f.rejectReason === "MONTHLY_CAP"), "引用新版本行（limit=3）的新 run 应触发 MONTHLY_CAP——证明规则参数确实来自被引用快照");
  } finally {
    db.close();
  }
});

test("快照禁用规则：max_monthly_trades.enabled=false → 月频上限放开（不拒 MONTHLY_CAP，回读守护同源）", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-ver", "2026-03-01");
    insertKlines(db, [...flatDays("SH510300", "2026-03-01", 25, 10)]);
    db.prepare(
      `INSERT OR IGNORE INTO strategies (name, enabled, params_json, created_at, updated_at, params_version) VALUES ('ma_cross', 1, '{"fast":2,"slow":3}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)`,
    ).run();
    // INSERT 新 rules_version（max_monthly_trades.enabled=false）→ 引擎不拒 MONTHLY_CAP
    const snapshot = canonicalRulesSnapshot(db, { max_monthly_trades: { enabled: false, params: { limit: 3 } } });
    const ins = db
      .prepare(`INSERT INTO rules_version (version_tag, canonical_rules_json, digest, created_at) VALUES ('v3-disabled', ?, ?, ?)`)
      .run(snapshot.canonicalJson, snapshot.digest, "2026-12-24T10:00:00.000Z");
    const disabledRulesId = Number(ins.lastInsertRowid);
    const script: Record<string, ("buy" | "exit")[]> = {};
    for (let i = 1; i <= 25; i++) script[`2026-03-${String(i).padStart(2, "0")}`] = i % 2 === 1 ? ["buy"] : ["exit"];
    const res = executeRun(input(db, { rulesId: disabledRulesId, signalScript: script }));
    assert.ok(!res.fills.some((f) => f.rejectReason === "MONTHLY_CAP"), "快照禁用该规则时不得拒 MONTHLY_CAP（enabled=false→∞）");
    const buyRounds = res.fills.filter((f) => f.action === "buy" && !f.rejectReason).length;
    assert.ok(buyRounds > 8, `禁用后应突破 8 回合上限（实际 ${buyRounds}）——摘 enabled=false 分支→红`);
  } finally {
    db.close();
  }
});

test("版本化：costId/rulesId 不存在 → 400 语义拒绝（executeRun 前置校验）", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-ver", "2026-03-01");
    db.prepare(
      `INSERT OR IGNORE INTO strategies (name, enabled, params_json, created_at, updated_at, params_version) VALUES ('ma_cross', 1, '{"fast":2,"slow":3}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)`,
    ).run();
    // input() 内部会再 seedRevision——幂等（同键返回既有 id）
    assert.throws(() => executeRun(input(db, { costId: 99999 })), /cost_rule/i, "costId 不存在必须拒绝");
    assert.throws(() => executeRun(input(db, { rulesId: 99999 })), /rules_version/i, "rulesId 不存在必须拒绝");
    assert.throws(() => executeRun(input(db, { snapshotId: "snap-nope" })), /snapshot/i, "snapshotId 不存在必须拒绝");
    assert.throws(() => executeRun(input(db, { revisionId: 99999 })), /revision/i, "revisionId 不存在必须拒绝");
    assert.throws(
      () => executeRun(input(db, { costId: seededCostRuleId(db, "etf-w3"), slippageRateOverride: 0 })),
      /滑点|slippage/i,
      "ETF 池滑点为零必须拒绝（§5-1：断言滑点非零）",
    );
  } finally {
    db.close();
  }
});

test("同版本判定器：params 只读 revisionId 锁定的 params_json 快照（registry 改参不影响旧判定）", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-ver", "2026-03-01");
    // registry 登记 paramsVersion=2（与 revision 一致，避免 VERSION_CHANGED 前置拒绝）——
    // v4/v8 种子已有 ma_cross 行（params_version=1），这里 UPDATE 到 2
    db.prepare(`UPDATE strategies SET params_version = 2, params_json = '{"fast":2,"slow":3}' WHERE name = 'ma_cross'`).run();
    // 修正序列：fast=2/slow=3 在 flat 10 元不交叉；用台阶序列构造金叉
    const closes = [10, 10, 10, 10.5, 11.5, 10, 10];
    const rows = closes.map((p, i) => day("SH510300", `2026-03-0${i + 1}`, { open: p, high: p, low: p, close: p }));
    insertKlines(db, rows);
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}', paramsVersion: 2 });
    const a = executeRun(input(db, { revisionId: revId, strategyParams: undefined, signalScript: undefined }));
    // 模拟 registry 改参：新增 params_version=3 行（不动 v2 行）
    seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":5,"slow":50}', paramsVersion: 3 });
    const b = executeRun(input(db, { revisionId: revId, strategyParams: undefined, signalScript: undefined }));
    assert.equal(
      sha256Hex({ fills: a.fills, equity: a.equity }),
      sha256Hex({ fills: b.fills, equity: b.equity }),
      "同 revisionId 判定器语义锁定：registry 新版本行不影响旧 revision 重放",
    );
  } finally {
    db.close();
  }
});
