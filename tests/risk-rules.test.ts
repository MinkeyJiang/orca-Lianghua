/**
 * 批3a（M7 风控规则引擎）测试
 * ================================
 * - 迁移 v5：risk_rules 表 + 内置 seed（3 持仓规则 + 3 异动阈值规则）+ 幂等；
 * - 规则定义与 seed 对齐（防漂移）；与批2e anomaly 默认值一致（回归保障）；
 * - 规则评估纯函数：各规则触发/不触发/边界（恰好等于阈值）/参数非法/数据缺失标注；
 * - API：GET 默认规则 / PUT 更新 / 非法参数 400 / 未知名 404 / 更新后评估生效；
 * - N4 阈值规则化：默认行为与批2e完全一致；改表后 detectAnomalies 即时生效。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";
import {
  RISK_RULE_DEFS,
  RISK_RULE_SEED,
  listRiskRules,
  loadEnabledRiskParams,
  rulesFromParams,
  evaluateRiskRule,
  evaluateRiskRules,
  validateRiskParams,
  updateRiskRule,
  triggeredRuleNames,
  parseRiskParamsJson,
  getRiskRuleDef,
  defaultParamsOf,
} from "../src/server/risk.ts";
import type { RiskEvalContext } from "../src/server/risk.ts";
import {
  detectAnomalies,
  getAnomalyThresholds,
  thresholdsFromRiskRows,
  defaultAnomalyThresholds,
  _resetAnomaly,
  type SnapshotTick,
} from "../src/server/anomaly.ts";
import { SPOT_TIMEOUT_MS } from "../src/server/akshare.ts";
import { runScan, getScanResults } from "../src/server/scan.ts";

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

const T0 = "2026-12-16T01:00:00+00:00";
const plus30s = (iso: string) => new Date(Date.parse(iso) + 30_000).toISOString();

function q(code: string, price: number | null, pct: number | null, volume: number | null = 100) {
  return { code, name: code, price, pct_chg: pct, volume, amount: 1000 };
}

// ---------- 迁移 v5 ----------

test("risk：迁移 v5 建 risk_rules 表并 seed 六条规则（幂等）", () => {
  freshDb();
  const db = getDb();
  assert.ok(TARGET_SCHEMA_VERSION >= 5, "schema 版本应递增到 ≥5");
  const cols = (db.prepare("PRAGMA table_info(risk_rules)").all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(cols, ["name", "enabled", "params_json", "created_at", "updated_at"]);
  const rows = db.prepare("SELECT name, enabled, params_json FROM risk_rules ORDER BY name").all() as {
    name: string;
    enabled: number;
    params_json: string;
  }[];
  assert.deepEqual(
    rows.map((r) => r.name),
    [
      "anomaly_limit",
      "anomaly_surge",
      "anomaly_volume",
      "max_monthly_trades",
      "sector_exposure",
      "single_position",
    ],
  );
  assert.ok(rows.every((r) => r.enabled === 1));
  // 幂等：重复迁移不报错不重复，用户改动不覆盖
  updateRiskRule("single_position", { params: { maxPct: 55 } });
  runMigrations(db);
  const count = db.prepare("SELECT COUNT(*) AS n FROM risk_rules").get() as { n: number };
  assert.equal(count.n, 6, "不应重复 seed");
  const kept = db.prepare("SELECT params_json FROM risk_rules WHERE name = 'single_position'").get() as {
    params_json: string;
  };
  assert.equal(JSON.parse(kept.params_json).maxPct, 55, "重跑迁移不应把用户改动重置回默认");
  closeDb();
});

test("risk：RISK_RULE_SEED 与 migrations v5 seed 完全一致（防漂移）", () => {
  freshDb();
  const db = getDb();
  const rows = db.prepare("SELECT name, params_json FROM risk_rules").all() as {
    name: string;
    params_json: string;
  }[];
  const byName = new Map(rows.map((r) => [r.name, JSON.parse(r.params_json)]));
  for (const seed of RISK_RULE_SEED) {
    assert.deepEqual(byName.get(seed.name), seed.params, `规则 ${seed.name} 的 seed 参数应与定义一致`);
  }
  closeDb();
});

test("risk：默认阈值与批2e写死常量一致（N4 回归保障）", () => {
  const surge = getRiskRuleDef("anomaly_surge")!;
  const volume = getRiskRuleDef("anomaly_volume")!;
  const limit = getRiskRuleDef("anomaly_limit")!;
  assert.equal(defaultParamsOf(surge).surgePct, 3.0);
  assert.equal(defaultParamsOf(surge).windowMs, 5 * 60 * 1000);
  assert.equal(defaultParamsOf(volume).volumeRatio, 2.0);
  assert.equal(defaultParamsOf(limit).upPct, 9.9);
  assert.equal(defaultParamsOf(limit).downPct, -9.9);
});

// ---------- 服务层：listRiskRules / loadEnabledRiskParams / updateRiskRule ----------

test("risk：listRiskRules 全量（参数缺字段回填默认值）", () => {
  freshDb();
  const rules = listRiskRules();
  assert.equal(rules.length, RISK_RULE_DEFS.length);
  const sp = rules.find((r) => r.name === "single_position")!;
  assert.equal(sp.enabled, true);
  assert.deepEqual(sp.params, { maxPct: 30 });
  // 破坏 params_json：缺字段回退默认
  getDb().prepare("UPDATE risk_rules SET params_json = '{broken' WHERE name = 'single_position'").run();
  const after = listRiskRules().find((r) => r.name === "single_position")!;
  assert.deepEqual(after.params, { maxPct: 30 }, "坏 JSON 回退默认参数");
  closeDb();
});

test("risk：loadEnabledRiskParams 只含启用规则；rulesFromParams 过滤未启用", () => {
  freshDb();
  updateRiskRule("single_position", { enabled: false });
  const enabled = loadEnabledRiskParams();
  assert.ok(!enabled.has("single_position"));
  assert.ok(enabled.has("max_monthly_trades"));
  const names = rulesFromParams(enabled).map((r) => r.name);
  assert.ok(!names.includes("single_position"));
  closeDb();
});

test("risk：updateRiskRule 参数校验（合并/边界/未知/未知规则/空体）", () => {
  freshDb();
  // 只更新一个字段与现有合并
  const merged = updateRiskRule("single_position", { params: { maxPct: 45 } });
  assert.deepEqual(merged.params, { maxPct: 45 });
  // enabled 与 params 同时更新
  const both = updateRiskRule("single_position", { enabled: false, params: { maxPct: 20 } });
  assert.equal(both.enabled, false);
  assert.deepEqual(both.params, { maxPct: 20 });
  // 空参数体：仅改 enabled 的合法习惯，参数不变（不报错）
  const keepParams = updateRiskRule("single_position", { params: {} });
  assert.deepEqual(keepParams.params, { maxPct: 20 });
  // 非法：非数值 / 越界 / 未知键 / 未知规则 / enabled 非 boolean / 全空体
  assert.throws(() => updateRiskRule("single_position", { params: { maxPct: "abc" } }), /必须为数值/);
  assert.throws(() => updateRiskRule("single_position", { params: { maxPct: 0 } }), /须在/);
  assert.throws(() => updateRiskRule("single_position", { params: { maxPct: 101 } }), /须在/);
  assert.throws(() => updateRiskRule("single_position", { params: { nope: 5 } }), /未知参数/);
  assert.throws(() => updateRiskRule("nope", { params: { maxPct: 5 } }), /未知规则/);
  assert.throws(() => updateRiskRule("single_position", { enabled: "yes" }), /boolean/);
  assert.throws(() => updateRiskRule("single_position", {}), /至少提供/);
  // 边界值合法（恰好 min/max）
  const minOk = updateRiskRule("single_position", { params: { maxPct: 1 } });
  assert.equal(minOk.params.maxPct, 1);
  const maxOk = updateRiskRule("single_position", { params: { maxPct: 100 } });
  assert.equal(maxOk.params.maxPct, 100);
  // downPct 必须为负：正数越界拒绝
  assert.throws(() => updateRiskRule("anomaly_limit", { params: { downPct: 5 } }), /须在/);
  closeDb();
});

test("risk：validateRiskParams 纯校验（非法值抛错）", () => {
  assert.deepEqual(validateRiskParams("anomaly_surge", { surgePct: 5 }, { surgePct: 3, windowMs: 300000 }), {
    surgePct: 5,
    windowMs: 300000,
  });
  assert.throws(() => validateRiskParams("anomaly_surge", { surgePct: 0.05 }, null), /须在/);
  assert.throws(() => validateRiskParams("max_monthly_trades", { limit: 501 }, null), /须在/);
});

test("risk：parseRiskParamsJson 容错", () => {
  assert.equal(parseRiskParamsJson(null), null);
  assert.equal(parseRiskParamsJson(""), null);
  assert.equal(parseRiskParamsJson("{broken"), null);
  assert.equal(parseRiskParamsJson("[1]"), null);
  assert.deepEqual(parseRiskParamsJson('{"maxPct":40,"junk":"x"}'), { maxPct: 40 });
});

// ---------- 纯函数评估：单票仓位上限 ----------

const baseCtx: RiskEvalContext = {
  positions: [
    { code: "SH600519", sector: null, weightPercent: 45.5 },
    { code: "SH510500", sector: null, weightPercent: 30 },
  ],
  monthlyTrades: null,
};

function ruleOf(name: string, overrides: Partial<{ enabled: boolean; params: Record<string, number> }> = {}) {
  const def = getRiskRuleDef(name)!;
  return { name: def.name, type: def.type, enabled: overrides.enabled ?? true, params: { ...defaultParamsOf(def), ...(overrides.params ?? {}) } };
}

test("risk：single_position 触发/不触发/边界（恰好等于阈值不触发）", () => {
  // 45.5% > 30% → 触发
  const hit = evaluateRiskRule(ruleOf("single_position"), baseCtx);
  assert.equal(hit.status, "triggered");
  assert.equal(hit.observed, 45.5);
  assert.equal(hit.limit, 30);
  assert.ok(hit.message.includes("SH600519"));
  // 恰好等于阈值 → 不触发（上限语义：不超过）
  const exact = evaluateRiskRule(ruleOf("single_position", { params: { maxPct: 45.5 } }), baseCtx);
  assert.equal(exact.status, "passed");
  // 低于阈值 → 通过
  const ok = evaluateRiskRule(ruleOf("single_position", { params: { maxPct: 46 } }), baseCtx);
  assert.equal(ok.status, "passed");
  // 全部 weightPercent 缺失 → skipped + missingData（不虚造）
  const missing = evaluateRiskRule(ruleOf("single_position"), {
    positions: [{ code: "SH600519", sector: null, weightPercent: null }],
    monthlyTrades: null,
  });
  assert.equal(missing.status, "skipped");
  assert.ok(missing.missingData);
  // 无持仓 → skipped
  const empty = evaluateRiskRule(ruleOf("single_position"), { positions: [], monthlyTrades: null });
  assert.equal(empty.status, "skipped");
});

test("risk：sector_exposure 触发/边界/数据缺失标注", () => {
  const ctx: RiskEvalContext = {
    positions: [
      { code: "SH600001", sector: "白酒", weightPercent: 25 },
      { code: "SH600002", sector: "白酒", weightPercent: 20 },
      { code: "SZ000003", sector: "银行", weightPercent: 30 },
    ],
    monthlyTrades: null,
  };
  // 白酒 45% > 40% → 触发
  const hit = evaluateRiskRule(ruleOf("sector_exposure"), ctx);
  assert.equal(hit.status, "triggered");
  assert.equal(hit.observed, 45);
  assert.ok(hit.message.includes("白酒"));
  // 恰好等于阈值 → 不触发
  const exact = evaluateRiskRule(ruleOf("sector_exposure", { params: { maxPct: 45 } }), ctx);
  assert.equal(exact.status, "passed");
  // sector 全缺失 → skipped + missingData
  const missing = evaluateRiskRule(ruleOf("sector_exposure"), baseCtx);
  assert.equal(missing.status, "skipped");
  assert.ok(missing.missingData?.includes("sector"));
});

test("risk：max_monthly_trades 恰好等于阈值即触发（次数上限语义）；缺失不虚造", () => {
  const ctx: RiskEvalContext = { positions: [], monthlyTrades: 20 };
  const hit = evaluateRiskRule(ruleOf("max_monthly_trades"), ctx);
  assert.equal(hit.status, "triggered", "达到 20 笔上限即触发");
  const below = evaluateRiskRule(ruleOf("max_monthly_trades"), { positions: [], monthlyTrades: 19 });
  assert.equal(below.status, "passed");
  // 缺失 → skipped + missingData（不编造 0）
  const missing = evaluateRiskRule(ruleOf("max_monthly_trades"), baseCtx);
  assert.equal(missing.status, "skipped");
  assert.ok(missing.missingData);
});

test("risk：未启用 → skipped；anomaly 规则无持仓评估语义；未知规则名防御", () => {
  const off = evaluateRiskRule(ruleOf("single_position", { enabled: false }), baseCtx);
  assert.equal(off.status, "skipped");
  const anomaly = evaluateRiskRule(ruleOf("anomaly_surge"), baseCtx);
  assert.equal(anomaly.status, "skipped");
  const unknown = evaluateRiskRule(
    { name: "ghost_rule", type: "exposure", enabled: true, params: {} },
    baseCtx,
  );
  assert.equal(unknown.status, "skipped");
});

test("risk：evaluateRiskRules 永不抛出（异常规则降级为 error 不影响其余）", () => {
  // params 缺字段（undefined 访问安全）→ 评估内部兜底，不抛
  const results = evaluateRiskRules(
    [
      { name: "single_position", type: "exposure", enabled: true, params: {} as Record<string, number> },
      ruleOf("max_monthly_trades"),
    ],
    baseCtx,
  );
  assert.equal(results.length, 2);
  for (const r of results) {
    assert.ok(["triggered", "passed", "skipped", "error"].includes(r.status));
  }
});

test("risk：triggeredRuleNames 汇总触发规则", () => {
  const results = evaluateRiskRules([ruleOf("single_position"), ruleOf("sector_exposure")], baseCtx);
  assert.deepEqual(triggeredRuleNames(results), ["single_position"]);
});

// ---------- runScan 集成：买入信号带 riskFlags；超限信号降级标注 ----------
test("risk：runScan 买入信号带 riskFlags；超限信号 riskDowngraded", () => {
  freshDb();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "risk-scan-")), "meta.json");
  fs.writeFileSync(
    file,
    JSON.stringify([
      { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
      { code: "SH600036", name: "招商银行", list_date: "2002-04-09", is_st: 0 },
    ]),
    "utf8",
  );
  process.env.AKSHARE_META_FILE = file;
  try {
    // 持仓：SH600519 占 90%（单票上限 30% → 触发）
    getDb()
      .prepare(
        "INSERT INTO positions (code, name, quantity, cost_price, buy_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("SH600519", "贵州茅台", 90, 10, "2026-01-01", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
    // 行情：平坦 20 根 + 末日上行 → 末日金叉 + 突破
    const ins = getDb().prepare(
      "INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const end = Date.parse("2026-12-16T00:00:00Z");
    const tx = getDb().transaction(() => {
      for (const code of ["SH600519", "SH600036"]) {
        [...Array(20).fill(10), 10.5].forEach((c, i) => {
          const date = new Date(end - (20 - i) * 86400000).toISOString().slice(0, 10);
          ins.run(code, date, c, c, c * 0.995, c, 10000, "test", "2026-01-01T00:00:00Z");
        });
      }
    });
    tx();
    const summary = runScan({ date: "2026-12-16", log: false });
    assert.ok(summary.signals >= 2, "两股各至少一条买入信号");
    const rows = getScanResults("2026-12-16");
    const maotai = rows.filter((r) => r.code === "SH600519" && r.signal.type === "buy");
    assert.ok(maotai.length >= 1);
    const flagged = maotai.find((r) => (r.signal as { riskFlags?: unknown }).riskFlags != null);
    assert.ok(flagged, "买入信号应带 riskFlags");
    const sig = flagged!.signal as { riskDowngraded?: boolean; reason?: string };
    assert.equal(sig.riskDowngraded, true, "SH600519 超单票上限 → 降级标注");
    assert.match(sig.reason ?? "", /风控降级：single_position/);
    // 招商银行不在持仓 → 不降级；single_position 因无权重数据 skipped（缺失显式标注）
    const bank = rows.filter((r) => r.code === "SH600036" && r.signal.type === "buy");
    assert.ok(bank.length >= 1);
    const bankSig = bank[0]!.signal as {
      riskDowngraded?: boolean;
      riskFlags?: { rule: string; status: string; missingData?: string }[];
    };
    assert.notEqual(bankSig.riskDowngraded, true);
    const spFlag = bankSig.riskFlags?.find((f) => f.rule === "single_position");
    assert.ok(spFlag, "single_position 评估结果应出现在 riskFlags");
    assert.equal(spFlag.status, "skipped");
    assert.ok(spFlag.missingData, "无权重数据 → 显式标注缺失（不虚造通过）");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- API 层 ----------

test("API：GET /api/risk/rules 默认规则 + PUT 更新/400/404 + 更新后评估生效", async () => {
  freshDb();
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    // 读取默认规则
    const r1 = await fetch(`${base}/api/risk/rules`);
    assert.equal(r1.status, 200);
    const b1 = (await r1.json()) as { rules: { name: string; enabled: boolean; params: Record<string, number> }[] };
    assert.equal(b1.rules.length, 6);
    const sp = b1.rules.find((r) => r.name === "single_position")!;
    assert.equal(sp.enabled, true);
    assert.equal(sp.params.maxPct, 30);

    // 更新规则
    const r2 = await fetch(`${base}/api/risk/rules/single_position`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params: { maxPct: 25 } }),
    });
    assert.equal(r2.status, 200);
    const b2 = (await r2.json()) as { name: string; params: Record<string, number> };
    assert.equal(b2.params.maxPct, 25);

    // 非法参数 400
    const r3 = await fetch(`${base}/api/risk/rules/single_position`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params: { maxPct: 0 } }),
    });
    assert.equal(r3.status, 400);
    const b3 = (await r3.json()) as { error?: string };
    assert.ok(b3.error);
    // 未知键 400
    const r3b = await fetch(`${base}/api/risk/rules/single_position`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params: { junk: 1 } }),
    });
    assert.equal(r3b.status, 400);
    // 非数值 400
    const r3c = await fetch(`${base}/api/risk/rules/single_position`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params: { maxPct: "high" } }),
    });
    assert.equal(r3c.status, 400);
    // enabled 非 boolean 400
    const r3d = await fetch(`${base}/api/risk/rules/single_position`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: 1 }),
    });
    assert.equal(r3d.status, 400);
    // 未知规则 404
    const r4 = await fetch(`${base}/api/risk/rules/ghost`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params: { maxPct: 10 } }),
    });
    assert.equal(r4.status, 404);

    // 更新后读取生效
    const r5 = await fetch(`${base}/api/risk/rules`);
    const b5 = (await r5.json()) as { rules: { name: string; params: Record<string, number> }[] };
    assert.equal(b5.rules.find((r) => r.name === "single_position")!.params.maxPct, 25);

    // 更新后评估即时生效：单票上限降到 25% 后，45.5% 持仓的评估结果应触发
    const evalAfter = evaluateRiskRules(rulesFromParams(loadEnabledRiskParams()), baseCtx);
    assert.ok(
      triggeredRuleNames(evalAfter).includes("single_position"),
      "PUT 后评估读表即时生效",
    );
  } finally {
    server.close();
    closeDb();
  }
});

// ---------- N4 阈值规则化：默认行为与批2e一致 + 改表即时生效 ----------

test("anomaly：默认阈值（risk_rules seed）判定行为与批2e一致", () => {
  freshDb();
  _resetAnomaly();
  const prev: SnapshotTick = { ts: T0, stocks: [q("SH600001", 10.0, 1.0)] };
  // 拉升 4% ≥ 3% → 事件
  const surge: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600001", 10.4, 5.0)] };
  assert.equal(detectAnomalies(prev, surge).filter((e) => e.kind === "拉升").length, 1);
  // 2.9% 不触发
  const below: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600001", 10.29, 3.9)] };
  assert.equal(detectAnomalies(prev, below).filter((e) => e.kind === "拉升").length, 0);
  // 恰好 3% → 触发
  const exact: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600001", 10.3, 4.0)] };
  assert.equal(detectAnomalies(prev, exact).filter((e) => e.kind === "拉升").length, 1);
  // 放量 2 倍 → 事件；1.9 倍 → 无
  const vol: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600001", 10.0, 1.0, 200)] };
  assert.equal(detectAnomalies(prev, vol).filter((e) => e.kind === "放量").length, 1);
  const volBelow: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600001", 10.0, 1.0, 190)] };
  assert.equal(detectAnomalies(prev, volBelow).filter((e) => e.kind === "放量").length, 0);
  // 封板：+10% ≥ 9.9% → 封板
  const sealed: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600001", 11.0, 10.0)] };
  assert.equal(detectAnomalies(prev, sealed).filter((e) => e.kind === "封板").length, 1);
  closeDb();
});

test("anomaly：改 risk_rules 阈值后 detectAnomalies 即时生效", () => {
  freshDb();
  _resetAnomaly();
  const prev: SnapshotTick = { ts: T0, stocks: [q("SH600001", 10.0, 1.0)] };
  // +2% 在默认 3% 下不触发
  const small: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600001", 10.2, 3.0)] };
  assert.equal(detectAnomalies(prev, small).filter((e) => e.kind === "拉升").length, 0);
  // 阈值改 1.5% 后同一序列触发
  updateRiskRule("anomaly_surge", { params: { surgePct: 1.5 } });
  assert.equal(detectAnomalies(prev, small).filter((e) => e.kind === "拉升").length, 1);
  // 禁用 anomaly_volume：量比 3 倍也不再触发
  const prev2: SnapshotTick = { ts: T0, stocks: [q("SZ000002", 10.0, 1.0, 100)] };
  const heavy: SnapshotTick = { ts: plus30s(T0), stocks: [q("SZ000002", 10.0, 1.0, 300)] };
  assert.equal(detectAnomalies(prev2, heavy).filter((e) => e.kind === "放量").length, 1);
  updateRiskRule("anomaly_volume", { enabled: false });
  assert.equal(detectAnomalies(prev2, heavy).filter((e) => e.kind === "放量").length, 0, "禁用后不判放量");
  closeDb();
});

test("anomaly：thresholdsFromRiskRows 缺失字段回退默认；禁用规则阈值取无穷（恒不触发）", () => {
  freshDb();
  const rows = listRiskRules();
  const th = thresholdsFromRiskRows(rows);
  assert.equal(th.source, "risk_rules");
  assert.equal(th.surgePct, 3.0);
  assert.equal(th.volumeRatio, 2.0);
  assert.equal(th.limitUpPct, 9.9);
  assert.equal(th.limitDownPct, -9.9);
  // 禁用 → ±Infinity（不触发）
  updateRiskRule("anomaly_limit", { enabled: false });
  const thOff = thresholdsFromRiskRows(listRiskRules());
  assert.equal(thOff.limitUpPct, Number.POSITIVE_INFINITY);
  assert.equal(thOff.limitDownPct, Number.NEGATIVE_INFINITY);
  // 默认回退
  const d = defaultAnomalyThresholds();
  assert.equal(d.source, "default");
  assert.equal(d.surgePct, 3.0);
  closeDb();
});

test("anomaly：getAnomalyThresholds 表缺席时回退默认且不抛（DROP 表后读取异常的兑底）", () => {
  freshDb();
  getDb().exec("DROP TABLE risk_rules");
  // listRiskRules 捕获查询异常回退默认集 → 阈值数值与默认一致（缺表不改变默认行为）
  const th = getAnomalyThresholds();
  assert.equal(th.surgePct, 3.0);
  assert.equal(th.volumeRatio, 2.0);
  assert.equal(th.limitUpPct, 9.9);
  assert.equal(th.limitDownPct, -9.9);
  closeDb();
});

// ---------- 小修 c：spot 超时收紧到 2s（已被方案2取代，回归锁随行更新） ----------

test("risk：SPOT_TIMEOUT_MS 对齐登记预算 25s（方案2，备用链首拉 11-20s 不再超预算熔断）", () => {
  assert.ok(SPOT_TIMEOUT_MS <= 25_000);
  assert.ok(SPOT_TIMEOUT_MS >= 20_000); // 必须覆盖腾讯备用链首拉实测上限 ~20s
  assert.equal(SPOT_TIMEOUT_MS, 25_000);
});
