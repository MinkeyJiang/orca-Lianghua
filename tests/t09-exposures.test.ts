/**
 * S1-T09 · 持仓与估值（A09 exposures）—— 失败测试先行（先红后绿）
 * ================================
 * 依据：04 R09+C09（缺价不制造亏损 / 币种拆分 / 现金未知不算总权益权重 / 持仓 CRUD 回归）；
 * 07 A09（GET /api/v2/exposures：byCurrency、coverage、availableCash、riskVersion、gaps；
 * v2 信封 ok/degraded/reason/traceId/data；409 修改冲突；保留旧持仓编辑与 PUT /api/risk/rules/:name）；
 * 12 C09（部分 +5 与全量未知分列。无有效汇率不折算，缺现金不算总权益权重，审计可回溯）；
 * 01 E11（行级缺报价返回 null，汇总市值按缺值加零，成本仍取全部 → 两笔各 100 只有报价 105
 * 会算出 −95 的缺陷）；PM 拍板口径：现金未核=首页显示独立「现金未核」状态，不计入总权益权重。
 *
 * 场景设计（hermetic，不碰生产库、不依赖真实行情源）：
 * - 行情注入：buildPositionsView / buildExposures 支持注入 quotesFn（纯夹具，不打源）；
 * - 部署态用例（createApp）经 pauseQuoteSource 停用 eastmoney-push2/quote（fail-closed
 *   全部 failed，确定性不联网），验证 A09 挂载可达与信封形态。
 *
 * 先红证据：scratch/evidence/t09-red-*.log + t09-red-index.md（破坏矩阵）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { createApp } from "../src/server/index.ts";
import { buildPositionsView } from "../src/server/portfolio.ts";
import { buildExposures } from "../src/server/exposures.ts";
import type { Stock } from "../src/shared/types.ts";

/** 每用例独立内存库（不碰生产库） */
function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

/** 部署态起服（测试端口；隔离内存库） */
async function startTestApp() {
  closeDb();
  openDb({ file: ":memory:" });
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address() as { port: number };
  return { server, base: `http://127.0.0.1:${addr.port}` };
}

/** 停用 quote 源（fail-closed：getQuotes 全 failed，不联网）——部署态确定性夹具 */
function pauseQuoteSource(): void {
  getDb()
    .prepare(
      `UPDATE source_registry SET status='paused' WHERE provider='eastmoney-push2' AND domain='quote'`,
    )
    .run();
}

/** 夹具报价构造（amount 数字单位与 Stock 类型对齐） */
function q(code: string, now: number, name = code): Stock {
  return { code, name, now, low: now, high: now, percent: 0, yesterday: now };
}

type QuotesFn = (codes: string[]) => Promise<{ quotes: import("../src/shared/types.ts").Stock[]; failed: string[] }>;

/** 直调持仓列表（绕过 API；用于部分行情等夹具注入） */
function seedPosition(code: string, quantity: number, costPrice: number): number {
  const r = getDb()
    .prepare(
      `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, NULL, '2026-12-24T00:00:00.000Z', '2026-12-24T00:00:00.000Z')`,
    )
    .run(code, "", quantity, costPrice);
  return Number(r.lastInsertRowid);
}

// ---------------------------------------------------------------------------
// E11 复现红：两笔各 100 成本，仅一笔有报价 105 → 现实现 −95（红）；
// 修复后：部分盈亏 +5 与全量未知分列（总盈亏 null + missingReason），禁止缺值加零。
// ---------------------------------------------------------------------------

test("T09 E11：部分缺价——已估值部分正常算盈亏 +5，总盈亏 null+missingReason（禁止缺值加零）", async () => {
  freshDb();
  seedPosition("SH600519", 1, 100); // 有报价：100 → 105，盈亏 +5
  seedPosition("HK00700", 1, 100); // 缺报价：市值/盈亏 null
  const quotesFn: QuotesFn = async (codes) => ({
    quotes: codes.filter((c) => c === "SH600519").map((c) => q(c, 105)),
    failed: codes.filter((c) => c !== "SH600519"),
  });
  const view = await buildPositionsView({ quotesFn });

  const valued = view.positions.find((p) => p.code === "SH600519")!;
  const missing = view.positions.find((p) => p.code === "HK00700")!;
  // 已估值行：正常算
  assert.equal(valued.marketValue, 105, "有报价行市值 = 数量×现价");
  assert.equal(valued.pnl, 5, "有报价行盈亏 = 105-100 = +5（不得被缺价行污染）");
  assert.ok(Math.abs((valued.pnlPercent ?? 0) - 5) < 1e-9, "已估值行 pnlPercent = 5（百分数）");
  // 缺价行：显式 null，不冒充
  assert.equal(missing.marketValue, null, "缺价行市值必须 null（不得按 0 摊入）");
  assert.equal(missing.pnl, null, "缺价行盈亏 null");
  // 汇总：缺价 → 总盈亏 null（+missingReason），禁止 105-200=-95
  assert.equal(view.summary.totalPnl, null, "部分缺价 → 总盈亏 null（禁止缺值加零造出 -95）");
  assert.equal(view.summary.totalPnlPercent, 0, "总收益率同口径：null 兑底为 0（接口字段非空约定）");
  assert.equal(view.summary.totalMarketValue, 105, "总市值 = 已估值部分 105（缺价不计入，不加零冒充）");
  assert.equal(view.summary.totalCost, 200, "成本仍取全部（已知口径）");
  assert.deepEqual(view.summary.missingQuoteCodes, ["HK00700"], "缺价清单透传");
  assert.equal(view.summary.missingReason, "PARTIAL_QUOTES", "部分缺价 → missingReason 显式标注");
  // 审计：行级参与/缺价留痕（C09 审计可回溯）
  assert.ok(view.summary.valuation, "summary.valuation 审计块必须存在");
  assert.deepEqual(view.summary.valuation.valuedCodes, ["SH600519"], "参与估值行留痕");
  assert.deepEqual(view.summary.valuation.missingCodes, ["HK00700"], "缺价行留痕");
});

test("T09 E11：全量未知（全部缺价）——总市值/总盈亏 null 分列，不得算 0 或负数", async () => {
  freshDb();
  seedPosition("SH600519", 1, 100);
  seedPosition("HK00700", 1, 100);
  const quotesFn: QuotesFn = async (codes) => ({ quotes: [], failed: [...codes] });
  const view = await buildPositionsView({ quotesFn });
  assert.equal(view.summary.totalMarketValue, null, "全量未知 → 总市值 null（不得冒充 0，已估值行为 0 行）");
  assert.equal(view.summary.totalPnl, null, "全量未知 → 总盈亏 null");
  assert.equal(view.summary.totalCost, 200, "成本仍真实可得（成本不依赖行情）");
  assert.equal(view.summary.missingReason, "ALL_QUOTES_MISSING", "全量未知 missingReason 显式");
  assert.equal(view.positions.every((p) => p.marketValue == null && p.pnl == null), true, "行级全 null");
});

test("T09 E11：全量有价——总盈亏数值正常（+5 场景回归不破）", async () => {
  freshDb();
  seedPosition("SH600519", 1, 100);
  seedPosition("SZ000651", 1, 100);
  const quotesFn: QuotesFn = async (codes) => ({
    quotes: [q("SH600519", 105), q("SZ000651", 100)],
    failed: [],
  });
  const view = await buildPositionsView({ quotesFn });
  assert.equal(view.summary.totalMarketValue, 205);
  assert.equal(view.summary.totalPnl, 5, "两笔全部有价 → 总盈亏 +5");
  assert.equal(view.summary.missingReason, null);
  // weight：两笔按市值占比（105/205=51.22%、100/205=48.78%，合计 100）
  assert.equal(view.positions[0]!.weightPercent, 51.22, "权重按已估值市值占比（市值加权）");
  assert.equal(view.positions[1]!.weightPercent, 48.78, "权重合计 100");
});

// ---------------------------------------------------------------------------
// C09-2 混合币种：按币种分列；无有效汇率不折算（不造汇率）；跨币汇总仅在汇率可得时
// ---------------------------------------------------------------------------

test("T09 C09-2：混合币种无汇率——byCurrency 分列、totalMarketValueCny null（不造汇率不折算）", async () => {
  freshDb();
  seedPosition("SH510500", 100, 6); // CNY：600 → 643.7
  seedPosition("HK00700", 200, 320); // HKD：64000 → 70720
  seedPosition("USAAPL", 1, 300); // USD：300 → 342.43
  const quotesFn: QuotesFn = async (codes) => ({
    quotes: [q("SH510500", 6.4370), q("HK00700", 353.6), q("USAAPL", 342.43)],
    failed: [],
  });
  const ex = await buildExposures({ quotesFn });
  assert.ok(ex.byCurrency, "A09 data.byCurrency 存在");
  const cur = new Map(ex.byCurrency.map((c) => [c.currency, c]));
  assert.ok(cur.has("CNY") && cur.has("HKD") && cur.has("USD"), "三币种分列（SH/SZ→CNY, HK→HKD, US→USD）");
  const cny = cur.get("CNY")!;
  assert.equal(cny.totalMarketValue, 643.7, "CNY 桶 = 100×6.437");
  assert.equal(cny.totalCost, 600, "CNY 桶成本");
  assert.equal(cny.totalPnl, 43.7, "CNY 桶内盈亏正常算");
  assert.equal(cny.positionCount, 1);
  const hkd = cur.get("HKD")!;
  assert.equal(hkd.totalMarketValue, 70720, "HKD 桶 = 200×353.6（原币，不折算）");
  assert.equal(hkd.totalPnl, 6720, "HKD 桶 = 70720-64000");
  // 跨币汇总：无汇率 → null（不造汇率）
  assert.equal(ex.totalMarketValue, null, "无有效汇率 → 跨币总市值 null（不得加总不同币种原值）");
  assert.equal(ex.totalPnl, null, "跨币总盈亏同口径 null");
  assert.ok(
    ex.gaps.some((g) => g.kind === "FX_RATE_UNAVAILABLE"),
    "gaps 显式列缺汇率（FX_RATE_UNAVAILABLE）",
  );
});

test("T09 C09-2：汇率可得时跨币汇总（注入 fxRates 夹具）+ 单币种场景正常数值", async () => {
  freshDb();
  seedPosition("SH510500", 100, 6);
  seedPosition("HK00700", 200, 320); // 200 股 × 353.6 = 70720 HKD
  const quotesFn: QuotesFn = async (codes) => ({
    quotes: [q("SH510500", 6.4370), q("HK00700", 353.6)],
    failed: [],
  });
  // 汇率注入（HKD→CNY 0.92；US→CNY 7.2 由夹具给全）
  const ex = await buildExposures({
    quotesFn,
    fxRates: { HKD: 0.92, USD: 7.2 },
  });
  assert.equal(ex.totalMarketValue, 643.7 + 70720 * 0.92, "汇率可得 → 跨币折算汇总（CNY 基准）");
  assert.equal(ex.fxBase, "CNY", "折算基准币种显式");
  // gaps 无 FX 缺口
  assert.equal(ex.gaps.some((g) => g.kind === "FX_RATE_UNAVAILABLE"), false, "汇率齐 → 无 FX gap");
});

// ---------------------------------------------------------------------------
// C09-3 现金未知：独立状态（PM 口径：首页独立「现金未核」状态展示），不计入总权益权重
// ---------------------------------------------------------------------------

test("T09 C09-3：现金未核——availableCash 独立状态 UNKNOWN，不入总权益、不造 0", async () => {
  freshDb();
  seedPosition("SH510500", 100, 6);
  const quotesFn: QuotesFn = async () => ({ quotes: [q("SH510500", 6.437)], failed: [] });
  const ex = await buildExposures({ quotesFn });
  // 本系统无现金数据源（无现金账本表）→ 显式 UNKNOWN
  assert.ok(ex.availableCash, "availableCash 字段存在");
  assert.equal(ex.availableCash.status, "UNKNOWN", "现金未核 = 独立状态字段（PM 口径）");
  assert.equal(ex.availableCash.amount, null, "金额未知 → null（不虚造 0）");
  assert.equal(ex.availableCash.currency, null, "币种未知 → null");
  assert.equal(
    ex.totalEquity,
    null,
    "总权益含现金 → 现金未知时总权益 null（缺现金不算总权益权重，不把未知当 0）",
  );
  // 权重口径：现金缺席时权重分母=已估值持仓市值（总权益权重不可得时行级权重仍按持仓内相对占比给出？）
  // —— PM 口径：现金未核不计入总权益权重。exposures 侧给 exposureBasis 显式说明。
  assert.equal(ex.exposureBasis, "POSITIONS_ONLY", "权重分母口径显式：仅持仓（现金未核不入分母）");
  assert.ok(
    ex.gaps.some((g) => g.kind === "CASH_UNVERIFIED"),
    "gaps 显式列现金未核（CASH_UNVERIFIED 语义）",
  );
});

// ---------------------------------------------------------------------------
// A09 GET /api/v2/exposures：信封 ok/degraded/reason/traceId/data + coverage + riskVersion
// ---------------------------------------------------------------------------

test("T09 A09：createApp 部署态 GET /api/v2/exposures 可达（信封+coverage+riskVersion+gaps）", async () => {
  const { server, base } = await startTestApp();
  try {
    pauseQuoteSource(); // fail-closed：全部缺价（确定性）
    // 种一笔持仓：缺价场景才有行级缺口可断言（空持仓 gaps 只有现金未核）
    const seed = await fetch(`${base}/api/positions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "SH510500", quantity: 100, costPrice: 6 }),
    });
    assert.equal(seed.status, 201, "种子持仓落库");
    const res = await fetch(`${base}/api/v2/exposures`);
    assert.equal(res.status, 200, "部分估值也是 200（07 A09：200 部分估值，总盈亏 null）");
    const body = (await res.json()) as {
      ok: boolean;
      degraded: boolean;
      reason: string | null;
      traceId: string;
      data: Record<string, unknown>;
    };
    assert.equal(body.ok, true);
    assert.equal(body.degraded, true, "缺价 → degraded=true");
    assert.ok(body.reason, "degraded 必须带 reason");
    assert.ok(body.traceId, "v2 信封必须有 traceId");
    const d = body.data as {
      asOf: string;
      byCurrency: { currency: string; totalMarketValue: number | null; totalCost: number; totalPnl: number | null; positionCount: number; coverage: { quoted: number; total: number } }[];
      coverage: { quoted: number; expected: number };
      availableCash: { status: string; amount: number | null; currency: string | null };
      riskVersion: string;
      gaps: { kind: string; code?: string; detail?: string }[];
      totalMarketValue: number | null;
      totalPnl: number | null;
    };
    assert.ok(Array.isArray(d.byCurrency), "data.byCurrency 数组");
    assert.ok("quoted" in d.coverage && "expected" in d.coverage, "data.coverage 行情覆盖率分母");
    assert.ok(typeof d.riskVersion === "string" && d.riskVersion.length > 0, "data.riskVersion 非空（risk_rules digest）");
    assert.ok(d.gaps.some((g) => g.kind === "QUOTE_MISSING"), "缺价 gap 显式（gaps.kind=QUOTE_MISSING）");
    // byCurrency 桶内带 per-bucket coverage
    for (const b of d.byCurrency) {
      assert.ok("coverage" in b, "桶级 coverage（行情覆盖率）");
    }
  } finally {
    server.close();
    closeDb();
  }
});

test("T09 A09：asOf 参数非法 → 400（INVALID_ASOF）；空持仓 → 200 空集（全零真实语义）", async () => {
  const { server, base } = await startTestApp();
  try {
    const bad = await fetch(`${base}/api/v2/exposures?asOf=2026-02-31`);
    assert.equal(bad.status, 400, "非真实日历日 → 400");
    const badBody = (await bad.json()) as { ok: boolean; code?: string };
    assert.equal(badBody.ok, false);
    assert.equal(badBody.code, "INVALID_ASOF", "错误附 code");

    const ok = await fetch(`${base}/api/v2/exposures`);
    assert.equal(ok.status, 200);
    const good = (await ok.json()) as { data: { byCurrency: unknown[]; coverage: { quoted: number; expected: number } } };
    assert.equal(good.data.byCurrency.length, 0, "无持仓 → byCurrency 空集");
    assert.equal(good.data.coverage.expected, 0, "expected=0 是真实语义（零持仓）");
  } finally {
    server.close();
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// C09-4 持仓 CRUD + 409 修改冲突回归：既有 CRUD 不破 + 并发修改带期望版本 → 409
// ---------------------------------------------------------------------------

test("T09 C09-4：持仓增删改回归（旧契约不动）+ PUT 带过期 If-Match → 409 VERSION_CONFLICT", async () => {
  const { server, base } = await startTestApp();
  try {
    // 增
    const res1 = await fetch(`${base}/api/positions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "700", quantity: 100, costPrice: 300 }),
    });
    assert.equal(res1.status, 201, "旧 POST 语义不变");
    const created = (await res1.json()) as { id: number; code: string; updatedAt: string };
    assert.equal(created.code, "HK00700");
    // 改（不带 If-Match：旧调用方完全兼容）
    const res2 = await fetch(`${base}/api/positions/${created.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantity: 200 }),
    });
    assert.equal(res2.status, 200, "旧 PUT（无 If-Match）照常 200");
    const updated = (await res2.json()) as { quantity: number; updatedAt: string };
    assert.equal(updated.quantity, 200);
    // 新语义：带正确 If-Match（当前 updatedAt）→ 200 且返回新 updatedAt
    const res3 = await fetch(`${base}/api/positions/${created.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": updated.updatedAt },
      body: JSON.stringify({ quantity: 300 }),
    });
    assert.equal(res3.status, 200, "If-Match 匹配 → 正常更新");
    const u3 = (await res3.json()) as { quantity: number; updatedAt: string };
    assert.equal(u3.quantity, 300);
    // 修改冲突：带过期 If-Match（早于当前值的固定旧值）→ 409 v2 信封（STATE_CONFLICT）
    // （避免同毫秒 updatedAt 碰撞：用确定的非当前值作过期版本）
    const stale = u3.updatedAt === updated.updatedAt ? new Date(Date.parse(updated.updatedAt) - 1000).toISOString() : updated.updatedAt;
    const res4 = await fetch(`${base}/api/positions/${created.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": stale },
      body: JSON.stringify({ quantity: 400 }),
    });
    assert.equal(res4.status, 409, "过期 If-Match → 409 修改冲突（07 A09）");
    const c4 = (await res4.json()) as { ok: boolean; code?: string; reason?: string };
    assert.equal(c4.ok, false);
    assert.equal(c4.code, "STATE_CONFLICT", "409 附 code");
    assert.ok(c4.reason, "409 附 reason");
    // 冲突后数据未变（拒绝写入）
    const res5 = await fetch(`${base}/api/positions`);
    const view5 = (await res5.json()) as { positions: { id: number; quantity: number }[] };
    assert.equal(view5.positions.find((p) => p.id === created.id)?.quantity, 300, "409 后数据不动");
    // 删（旧语义不变）
    const resDel = await fetch(`${base}/api/positions/${created.id}`, { method: "DELETE" });
    assert.equal(resDel.status, 200);
    const resMissing = await fetch(`${base}/api/positions/${created.id}`, { method: "DELETE" });
    assert.equal(resMissing.status, 404);
  } finally {
    server.close();
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// PM 终审 O-1（R09 估值语义裁定）：有持仓但全缺价 → 顶层与 byCurrency 桶
// totalMarketValue 必须 null（不展示 0）；只有空持仓才允许 0（真实零语义）。
// 破坏注入点（修复前行为）：跨币口径 crossOk=单币种 → sumInCny(空已估值集)=0
// → 有持仓全缺价顶层算出 0（冒充已估值归零）；桶级 b.quoted>0?…:null 桶级本对，
// 顶层-桶级不同口径即红。
// ---------------------------------------------------------------------------

test("T09 O-1：有持仓+全缺价——顶层 totalMarketValue/totalPnl=null、byCurrency 桶 null（不冒充 0）", async () => {
  freshDb();
  seedPosition("SH600519", 1, 100); // 唯一持仓（CNY 桶），但报价全缺
  const quotesFn: QuotesFn = async (codes) => ({ quotes: [], failed: [...codes] });
  const ex = await buildExposures({ quotesFn });
  assert.equal(ex.totalMarketValue, null, "有持仓+全缺价 → 顶层总市值 null（不冒充 0，PM O-1 裁定）");
  assert.equal(ex.totalPnl, null, "顶层总盈亏 null（无一行可估值，不汇总）");
  assert.equal(ex.byCurrency.length, 1, "有持仓 → CNY 桶存在");
  const cny = ex.byCurrency[0]!;
  assert.equal(cny.totalMarketValue, null, "桶级 totalMarketValue null（与顶层同口径）");
  assert.equal(cny.totalPnl, null, "桶级 totalPnl null（桶内全缺价）");
  assert.equal(cny.totalCost, 100, "桶级成本仍真实可得（成本不依赖行情）");
  assert.deepEqual(cny.coverage, { quoted: 0, total: 1 }, "桶级 coverage 真实（0/1）");
  assert.ok(
    ex.gaps.some((g) => g.kind === "ALL_QUOTES_MISSING"),
    "gaps 显式 ALL_QUOTES_MISSING（全量未知分列）",
  );
  assert.deepEqual(ex.coverage, { quoted: 0, expected: 1 }, "顶层 coverage 真实（0/1）");
  assert.deepEqual(ex.valuation.missingCodes, ["SH600519"], "审计留痕缺价行");
});

test("T09 O-1：空持仓——顶层 totalMarketValue=0/totalPnl=0（真实零语义）、byCurrency 空集", async () => {
  freshDb();
  const ex = await buildExposures({ quotesFn: async (codes) => ({ quotes: [], failed: [...codes] }) });
  assert.equal(ex.totalMarketValue, 0, "空持仓 → 0（真实零，非缺失冒充；PM O-1 唯一允许 0 的场景）");
  assert.equal(ex.totalPnl, 0, "空持仓 → 总盈亏 0");
  assert.equal(ex.byCurrency.length, 0, "无持仓 → 无币种桶（空集，不虚造桶）");
  assert.deepEqual(ex.coverage, { quoted: 0, expected: 0 }, "coverage 0/0 = 真实零持仓语义");
  assert.equal(ex.valuation.allQuotesKnown, true, "空持仓视为全可估（无缺口可留）");
});

test("T09 C09-4：PUT /api/risk/rules/:name 保留（A09 语义：固定纪律高于自定义配置——估值侧应用不变）", async () => {
  const { server, base } = await startTestApp();
  try {
    const res = await fetch(`${base}/api/risk/rules/single_position`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ params: { maxPct: 40 } }),
    });
    assert.equal(res.status, 200, "PUT /api/risk/rules/:name 保留");
    const row = (await res.json()) as { name: string; params: Record<string, number> };
    assert.equal(row.name, "single_position");
    assert.equal(row.params.maxPct, 40);
    // 固定纪律仍在：GET /api/rules（shared/rules.ts 阶梯/手数/T+1 硬纪律）照常可用
    const rules = await fetch(`${base}/api/rules`);
    assert.equal(rules.status, 200);
  } finally {
    server.close();
    closeDb();
  }
});
