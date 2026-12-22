/**
 * N1 持仓建议 / N2 今日推荐 测试（v2阶段2批2d）
 * - 四档判定单元测试（含边界：同股多信号取舍 = 卖出>减持>强买>持有）
 * - GET /api/advice 端到端（fixture 注入 scan_results + positions）
 * - GET /api/scan/summary 聚合（N2 推荐页统计条）
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import {
  decideAdvice,
  buildAdvice,
  buildRecommend,
  ADVICE_SEVERITY,
  RISK_NOTE,
} from "../src/server/advice.ts";
import type { PositionRiskContext } from "../src/shared/rules.ts";
import { registerValidation, resetValidationsForTest } from "../src/server/decisionGate.ts";

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

const BASE_CTX: PositionRiskContext = {
  pnlPercent: 0,
  weightPercent: 10,
  quantity: 100,
  buyDate: "2026-01-01",
  code: "SH600519",
  today: "2026-12-16",
};

/** 插入一条 scan_results（signal_json 结构与 scan.ts 产物一致） */
function seedScan(date: string, strategy: string, code: string, type: "buy" | "exit", reason: string, close = 10): void {
  getDb()
    .prepare(
      "INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(date, strategy, code, JSON.stringify({ type, reason, close }), new Date().toISOString());
}

/** 插入一条持仓（costPrice = price / (1 + pnl/100)，构造目标浮盈浮亏） */
function seedPosition(code: string, pnlPercent: number, name = "测试股"): void {
  const cost = 10 / (1 + pnlPercent / 100);
  getDb()
    .prepare(
      "INSERT INTO positions (code, name, quantity, cost_price, buy_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(code, name, 100, cost, "2026-01-01", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
}

/** T04-strict（PM 复检）：为放行样例补行业数据（stock_meta.sector 列，内存库临时 ALTER） */
function seedSectorMeta(code: string, name: string, sector: string): void {
  const db = getDb();
  const cols = (db.prepare("PRAGMA table_info(stock_meta)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("sector")) db.exec("ALTER TABLE stock_meta ADD COLUMN sector TEXT");
  db.prepare(
    "INSERT INTO stock_meta (code, name, list_date, is_st, sector) VALUES (?, ?, NULL, 0, ?) ON CONFLICT(code) DO UPDATE SET name = excluded.name, sector = excluded.sector",
  ).run(code, name, sector);
}

// ---------- 四档判定纯函数 ----------

test("advice：清仓线判定 —— -8% 与 +15% 为卖出", () => {
  const r1 = decideAdvice({ ctx: { ...BASE_CTX, pnlPercent: -8 }, hasExitSignal: false, hasBuySignal: false, inPosition: true });
  assert.equal(r1.advice, "卖出");
  assert.ok(r1.reasons.some((r) => r.includes("-8%")), JSON.stringify(r1.reasons));
  const r2 = decideAdvice({ ctx: { ...BASE_CTX, pnlPercent: 15 }, hasExitSignal: false, hasBuySignal: false, inPosition: true });
  assert.equal(r2.advice, "卖出");
  assert.ok(r2.reasons.some((r) => r.includes("+15%")), JSON.stringify(r2.reasons));
  // -7.99% 不到清仓线
  const r3 = decideAdvice({ ctx: { ...BASE_CTX, pnlPercent: -7.99 }, hasExitSignal: false, hasBuySignal: false, inPosition: true });
  assert.notEqual(r3.advice, "卖出");
});

test("advice：减持档 —— -3%/-5%/+8% 触发部分止盈止损", () => {
  for (const [pnl, label] of [[-3, "止损"], [-5, "止损"], [8, "止盈"]] as const) {
    const r = decideAdvice({ ctx: { ...BASE_CTX, pnlPercent: pnl }, hasExitSignal: false, hasBuySignal: false, inPosition: true });
    assert.equal(r.advice, "减持", `pnl=${pnl}`);
    assert.ok(r.reasons.some((x) => x.includes(label)), `pnl=${pnl} reasons=${JSON.stringify(r.reasons)}`);
  }
});

test("advice：强买 —— 当日 buy 信号且不在持仓", () => {
  const r = decideAdvice({ ctx: { ...BASE_CTX, pnlPercent: null }, hasExitSignal: false, hasBuySignal: true, inPosition: false });
  assert.equal(r.advice, "强买");
  assert.ok(r.reasons.some((x) => x.includes("买入信号")));
});

test("advice：持有 —— 持仓中、无信号、体检通过", () => {
  const r = decideAdvice({ ctx: { ...BASE_CTX, pnlPercent: 2 }, hasExitSignal: false, hasBuySignal: false, inPosition: true });
  assert.equal(r.advice, "持有");
  assert.ok(r.reasons.some((x) => x.includes("持有")));
});

test("advice：多信号取舍 —— 卖出 > 减持 > 强买 > 持有", () => {
  // exit 信号 + buy 信号同时存在（非持仓不可同时，用持仓场景验证 exit 优先）
  const r1 = decideAdvice({ ctx: { ...BASE_CTX, pnlPercent: -4 }, hasExitSignal: true, hasBuySignal: true, inPosition: true });
  assert.equal(r1.advice, "卖出", "exit 信号应压过减持档浮亏");
  // 减持档浮亏 + buy 信号 + 持仓 → 减持（buy 只对非持仓生效）
  const r2 = decideAdvice({ ctx: { ...BASE_CTX, pnlPercent: -4 }, hasExitSignal: false, hasBuySignal: true, inPosition: true });
  assert.equal(r2.advice, "减持");
  // 无持仓 + buy + 无风控触发 → 强买（弱于持有语义不适用：非持仓无"持有"）
  const r3 = decideAdvice({ ctx: { ...BASE_CTX, pnlPercent: null }, hasExitSignal: false, hasBuySignal: true, inPosition: false });
  assert.equal(r3.advice, "强买");
  // 严重度排序表契约
  assert.ok(ADVICE_SEVERITY["卖出"] > ADVICE_SEVERITY["减持"]);
  assert.ok(ADVICE_SEVERITY["减持"] > ADVICE_SEVERITY["强买"]);
  assert.ok(ADVICE_SEVERITY["强买"] > ADVICE_SEVERITY["持有"]);
});

test("advice：风险提示模板固定存在", () => {
  assert.ok(RISK_NOTE.includes("市场风险"));
  assert.ok(RISK_NOTE.includes("策略风险"));
});

// ---------- 端到端：GET /api/advice ----------

test("advice：端到端 —— 持仓浮亏+当日exit信号 → 卖出；非持仓buy → 强买；summary 计数", async () => {
  freshDb();
  resetValidationsForTest();
  registerValidation(getDb(), "SH600003", "ma_cross", "v1", "2026-12-16T00:00:00Z"); // T04：有效验证 → gate 放行强买
  seedSectorMeta("SH600003", "测试股", "食品饮料"); // T04-strict：行业数据齐备（PM 复检口径）
  try {
    const D = "2026-12-16";
    seedPosition("SH600001", -9, "深证测试"); // -9% → 卖出（-8%清仓线）
    seedPosition("SH600002", 2, "平安测试"); // +2% 无信号 → 持有
    seedScan(D, "ma_cross", "SH600003", "buy", "均线金叉（MA5 上穿 MA20）", 12.3); // 非持仓 → 强买
    seedScan(D, "breakout", "SH600001", "exit", "跌破 MA20", 8.9); // 持仓+exit → 卖出（双理由）

    const res = await buildAdvice(D);
    assert.equal(res.date, D);
    const byCode = new Map(res.items.map((i) => [i.code, i]));

    const a1 = byCode.get("SH600001")!;
    assert.equal(a1.advice, "卖出");
    assert.ok(a1.reasons.some((r) => r.includes("-8%")), JSON.stringify(a1.reasons));
    assert.ok(a1.reasons.some((r) => r.includes("离场信号")), JSON.stringify(a1.reasons));
    assert.ok(a1.riskNote.includes("策略风险"));

    assert.equal(byCode.get("SH600002")!.advice, "持有");
    assert.equal(byCode.get("SH600003")!.advice, "强买");
    assert.equal(byCode.get("SH600003")!.reasons[0], "均线金叉（MA5 上穿 MA20）");

    assert.deepEqual(res.summary, { 强买: 1, 持有: 1, 减持: 0, 卖出: 1 });
  } finally {
    closeDb();
  }
});

test("advice：空数据 —— 无持仓无信号返回空 items 不虚造", async () => {
  freshDb();
  try {
    const res = await buildAdvice("2026-12-16");
    assert.deepEqual(res.items, []);
    assert.deepEqual(res.summary, { 强买: 0, 持有: 0, 减持: 0, 卖出: 0 });
  } finally {
    closeDb();
  }
});

test("advice：非持仓股无买入信号不出现在建议里", async () => {
  freshDb();
  try {
    seedScan("2026-12-16", "ma_cross", "SH600009", "exit", "均线死叉", 9.9); // exit 但未持仓
    const res = await buildAdvice("2026-12-16");
    assert.deepEqual(res.items, [], "未持仓的 exit 信号不产生建议");
  } finally {
    closeDb();
  }
});

// ---------- N2：/api/scan/summary 聚合 ----------

test("recommend：buildRecommend 按策略分组 + 统计 + 名称回填", async () => {
  freshDb();
  try {
    const D = "2026-12-16";
    getDb()
      .prepare("INSERT INTO stock_meta (code, name, list_date, is_st) VALUES (?, ?, ?, ?)")
      .run("SH600003", "测试茅台", null, 0);
    seedScan(D, "ma_cross", "SH600003", "buy", "均线金叉（MA5 上穿 MA20）", 12.3);
    seedScan(D, "ma_cross", "SH600004", "buy", "均线金叉（MA5 上穿 MA20）", 5.6);
    seedScan(D, "breakout", "SH600005", "buy", "突破20日新高", 8.8);
    seedScan(D, "breakout", "SH600006", "exit", "跌破 MA20", 7.7); // exit 不进推荐

    const rec = await buildRecommend(D);
    assert.equal(rec.date, D);
    assert.equal(rec.totalBuySignals, 3);
    const groups = new Map(rec.strategies.map((g) => [g.strategy, g]));
    assert.equal(groups.get("ma_cross")!.stocks.length, 2);
    assert.equal(groups.get("breakout")!.stocks.length, 1);
    assert.equal(groups.get("breakout")!.stocks[0]!.code, "SH600005");
    // 名称来自 stock_meta；无 meta 的回退 null
    assert.equal(groups.get("ma_cross")!.stocks.find((s) => s.code === "SH600003")!.name, "测试茅台");
  } finally {
    closeDb();
  }
});

test("recommend：无扫描日期返回空分组（空态）", async () => {
  freshDb();
  try {
    const rec = await buildRecommend("2020-01-01");
    assert.equal(rec.totalBuySignals, 0);
    assert.deepEqual(rec.strategies, []);
  } finally {
    closeDb();
  }
});

// ---------- API 层 ----------

test("API：GET /api/advice 与 /api/scan/summary", async () => {
  freshDb();
  resetValidationsForTest();
  registerValidation(getDb(), "SH600003", "ma_cross", "v1", "2026-12-16T00:00:00Z");
  registerValidation(getDb(), "SH600005", "breakout", "v1", "2026-12-16T00:00:00Z");
  seedSectorMeta("SH600003", "测试股", "食品饮料"); // T04-strict：行业齐备
  seedSectorMeta("SH600005", "测试突破", "电子");
  try {
    const D = "2026-12-16";
    seedPosition("SH600001", -9, "深证测试");
    seedScan(D, "ma_cross", "SH600003", "buy", "均线金叉（MA5 上穿 MA20）", 12.3);
    seedScan(D, "breakout", "SH600005", "buy", "突破20日新高", 8.8);

    const { createApp } = await import("../src/server/index.ts");
    const app = createApp();
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const a = await fetch(`${base}/api/advice?date=${D}`);
      assert.equal(a.status, 200);
      const ab = (await a.json()) as { date: string; items: unknown[]; summary: Record<string, number> };
      assert.equal(ab.date, D);
      assert.ok(ab.items.length >= 2);
      assert.equal(ab.summary["卖出"], 1);
      assert.ok((ab.summary["强买"] ?? 0) >= 1, `强买应≥1（2只buy股+1只非持仓强买，实际 ${JSON.stringify(ab.summary)}）`);

      // 默认今天（北京时间）
      const { beijingToday } = await import("../src/server/signals.ts");
      const a2 = await fetch(`${base}/api/advice`);
      const ab2 = (await a2.json()) as { date: string };
      assert.equal(ab2.date, beijingToday());

      // 非法 date → 400
      const a3 = await fetch(`${base}/api/advice?date=bad`);
      assert.equal(a3.status, 400);

      // summary 聚合
      const s = await fetch(`${base}/api/scan/summary?date=${D}`);
      assert.equal(s.status, 200);
      const sb = (await s.json()) as { totalBuySignals: number; strategies: { strategy: string; stocks: unknown[] }[] };
      assert.equal(sb.totalBuySignals, 2);
      assert.ok(sb.strategies.length >= 1, "至少一个策略分组");

      // summary 缺 date → 400
      const s2 = await fetch(`${base}/api/scan/summary`);
      assert.equal(s2.status, 400);
    } finally {
      server.close();
    }
  } finally {
    closeDb();
  }
});
