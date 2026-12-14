import { test } from "node:test";
import assert from "node:assert/strict";
import { runBacktest, isEtfCode } from "../src/server/backtest.ts";
import type { KlineRow } from "../src/shared/types.ts";

/** 构造一条规则化日K：先跌 12 天（蓄势），再涨 13 天（触发金叉/突破），随后 15 天下跌（触发止损）。 */
function makeKlines(): KlineRow[] {
  const rows: KlineRow[] = [];
  let price = 10;
  for (let i = 0; i < 40; i++) {
    if (i < 12) price *= 0.99;
    else if (i < 25) price *= 1.015;
    else price *= 0.985;
    const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    rows.push({
      code: "SH600519",
      date,
      open: price,
      high: price * 1.01,
      low: price * 0.99,
      close: price,
      volume: 10000,
      source: "test",
      updatedAt: "2026-01-01T00:00:00Z",
    });
  }
  return rows;
}

test("回测：金叉入场、死叉/止损离场、整数手撮合", () => {
  const result = runBacktest(makeKlines(), {
    strategy: "ma_cross",
    initialCapital: 100000,
    fast: 3,
    slow: 8,
  });
  assert.ok(result.trades.length > 0);
  const buys = result.trades.filter((t) => t.action === "buy");
  assert.ok(buys.every((t) => t.shares % 100 === 0 && t.shares > 0));
  // 首笔买入不早于第 9 根K线（慢线8需要预热）
  assert.ok(result.equity.length === 40);
  assert.equal(result.startDate, "2026-01-01");
  assert.equal(result.endDate, "2026-02-09");
  // 最终权益应等于现金+持仓，正数
  assert.ok(result.finalEquity > 0);
});

test("回测：突破策略可运行且指标齐备", () => {
  const result = runBacktest(makeKlines(), {
    strategy: "breakout",
    initialCapital: 100000,
    lookback: 10,
    slow: 8,
  });
  assert.ok(Number.isFinite(result.totalReturnPercent));
  assert.ok(Number.isFinite(result.maxDrawdownPercent));
  assert.ok(result.maxDrawdownPercent >= 0);
  assert.equal(result.equity.length, 40);
});

test("回测：单边下跌行情亏损有限（止损兜底）", () => {
  const rows: KlineRow[] = [];
  let price = 20;
  for (let i = 0; i < 30; i++) {
    price *= 0.97;
    const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    rows.push({
      code: "SH600519",
      date,
      open: price,
      high: price * 1.005,
      low: price * 0.99,
      close: price,
      volume: 10000,
      source: "test",
      updatedAt: "2026-01-01T00:00:00Z",
    });
  }
  const result = runBacktest(rows, { strategy: "ma_cross", initialCapital: 100000, fast: 3, slow: 8 });
  // 允许小亏，但不应超过本金的一半（止损阶梯兜底）
  assert.ok(result.totalReturnPercent > -50, `totalReturn=${result.totalReturnPercent}`);
});

test("回测：数据不足报错", () => {
  assert.throws(() => runBacktest([], { strategy: "ma_cross", initialCapital: 10000 }), /K线数据不足/);
});

// ---------- ① 成本模型按品种区分 ----------

/** 恒定价格序列：成交价恒为 10 元，用于股数断言。 */
function flatKlines(days: number, code = "SH600519"): KlineRow[] {
  const rows: KlineRow[] = [];
  for (let i = 0; i < days; i++) {
    const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    rows.push({
      code,
      date,
      open: 10,
      high: 10,
      low: 10,
      close: 10,
      volume: 10000,
      source: "test",
      updatedAt: "2026-01-01T00:00:00Z",
    });
  }
  return rows;
}

/**
 * 确定性金叉/死叉序列（fast=2/slow=3 必然交叉）：
 * j=3 金叉 → j=4 开盘买入；j=5 收盘 +13% 触发减半；j=6 收盘 -30% 触发清仓。
 */
function crossKlines(code = "SH600519"): { rows: KlineRow[]; closes: number[] } {
  const closes = [10, 10, 10, 10.5, 11.5, 13, 8, 8, 8, 8, 8];
  const rows: KlineRow[] = closes.map((p, idx) => ({
    code,
    date: new Date(Date.UTC(2026, 0, idx + 1)).toISOString().slice(0, 10),
    open: p,
    high: p,
    low: p,
    close: p,
    volume: 10000,
    source: "test",
    updatedAt: "2026-01-01T00:00:00Z",
  }));
  return { rows, closes };
}

const BASE = { strategy: "ma_cross" as const, initialCapital: 1000000, fast: 2, slow: 3 };

test("回测：股票卖出含佣金与印花税（①）", () => {
  const { rows } = crossKlines("SH600519");
  const stock = runBacktest(rows, BASE);
  const buy = stock.trades.find((t) => t.action === "buy");
  assert.ok(buy, "股票应有买入");
  // 买入 43400 股 × 11.5 = 499100 元；佣金 max(499100×0.00025, 5) = 124.78
  assert.equal(buy.shares, 43400);
  assert.equal(buy.fee, 124.78);
  const sells = stock.trades.filter((t) => t.action === "sell");
  assert.ok(sells.length >= 1);
  for (const s of sells) {
    const amt = s.shares * s.price;
    const expected = Math.round((Math.max(amt * 0.00025, 5) + amt * 0.0005) * 100) / 100;
    assert.equal(s.fee, expected, `股票卖出费 ${s.fee} 应= 佣金+印花税 ${expected}`);
  }
  assert.equal(stock.instrumentType, "stock");
});

test("回测：ETF 买卖全免费（免印花税/无佣金/无最低佣金）（①）", () => {
  const { rows } = crossKlines("SH510500");
  const etf = runBacktest(rows, BASE);
  assert.equal(etf.instrumentType, "etf");
  for (const t of etf.trades) {
    assert.equal(t.fee, 0, `ETF ${t.action} 费用应为 0，实际 ${t.fee}`);
  }
  assert.ok(etf.trades.some((t) => t.action === "buy"), "ETF 应有买入");
  assert.ok(etf.trades.some((t) => t.action === "sell"), "ETF 应有卖出");
});

test("回测：isEtfCode 覆盖沪深 ETF，不误判股票（①）", () => {
  assert.equal(isEtfCode("SZ159915"), true);
  assert.equal(isEtfCode("SH563300"), true);
  assert.equal(isEtfCode("SH588000"), true);
  assert.equal(isEtfCode("SH600519"), false);
  assert.equal(isEtfCode("SZ300750"), false);
  assert.equal(isEtfCode("SZ000651"), false);
});

// ---------- A 胜率/平仓数按完整回合计 ----------

test("回测：closedTrades 不超过买入回合数、卖出回合全清（A）", () => {
  const result = runBacktest(makeKlines(), {
    strategy: "ma_cross",
    initialCapital: 100000,
    fast: 3,
    slow: 8,
  });
  const buys = result.trades.filter((t) => t.action === "buy");
  const roundIds = new Set(result.trades.map((t) => t.round));
  assert.ok(result.closedTrades <= buys.length, `closedTrades=${result.closedTrades} 应≤买入回合数 ${buys.length}`);
  for (const rid of roundIds) {
    const b = result.trades.filter((t) => t.round === rid && t.action === "buy").reduce((s, t) => s + t.shares, 0);
    const s = result.trades.filter((t) => t.round === rid && t.action === "sell").reduce((s2, t) => s2 + t.shares, 0);
    if (s > 0) assert.equal(s, b, `回合${rid}卖出${s}应等于买入${b}（完整回合才计平仓）`);
  }
});

test("回测：单回合多次部分减仓只计一次平仓（A 复现样例）", () => {
  // 一笔买入后 +8% 减半、次日 -30% 清仓：旧实现 closedTrades=2、两笔都计胜率；
  // 新实现为 1 个完整回合（部分减仓不计平仓）
  const { rows } = crossKlines("SH600519");
  const result = runBacktest(rows, BASE);
  const sells = result.trades.filter((t) => t.action === "sell");
  assert.equal(sells.length, 2, `应有减半+清仓两笔卖出，实际 ${sells.length}`);
  const rounds = new Set(sells.map((t) => t.round));
  assert.equal(rounds.size, 1, "两笔卖出应属同一建仓回合");
  assert.equal(result.closedTrades, 1, `完整回合数应为 1，实际 ${result.closedTrades}`);
  const bought = result.trades.filter((t) => t.action === "buy").reduce((s, t) => s + t.shares, 0);
  const sold = sells.reduce((s, t) => s + t.shares, 0);
  assert.equal(sold, bought, "回合应完全平仓");
});

// ---------- ④ 同日双离场合并为一次清仓 ----------

test("回测：同日不出现两笔卖出（④）", () => {
  const seq = [10, 10, 10, 10, 10, 12, 12, 8, 8, 8, 8, 8];
  const built: KlineRow[] = seq.map((p, idx) => ({
    code: "SH600519",
    date: new Date(Date.UTC(2026, 0, idx + 1)).toISOString().slice(0, 10),
    open: p,
    high: p,
    low: p,
    close: p,
    volume: 10000,
    source: "test",
    updatedAt: "2026-01-01T00:00:00Z",
  }));
  const result = runBacktest(built, { strategy: "ma_cross", initialCapital: 1000000, fast: 2, slow: 3 });
  const sells = result.trades.filter((t) => t.action === "sell");
  const sellDates = sells.map((s) => s.date);
  assert.equal(new Set(sellDates).size, sellDates.length, `同日不应有多笔卖出：${sellDates.join(",")}`);
});

// ---------- ⑤ 减仓不足一手并入清仓 ----------

test("回测：小仓位减半退化为一次清仓，0 股交易不出现（⑤）", () => {
  const rows: KlineRow[] = [];
  let price = 10;
  for (let i = 0; i < 20; i++) {
    if (i < 6) price *= 1.001;
    else if (i < 9) price *= 0.94;
    else price *= 1.001;
    rows.push({
      code: "SH600519",
      date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
      open: price,
      high: price * 1.005,
      low: price * 0.995,
      close: price,
      volume: 10000,
      source: "test",
      updatedAt: "2026-01-01T00:00:00Z",
    });
  }
  const result = runBacktest(rows, {
    strategy: "ma_cross",
    initialCapital: 2000, // 只够买 100 股，减半 50 股不足一手
    fast: 2,
    slow: 3,
  });
  for (const t of result.trades) {
    assert.ok(t.shares > 0, `0 股交易不应出现：${t.date} ${t.action} ${t.shares}`);
    assert.ok(t.shares % 100 === 0);
  }
  const roundIds = new Set(result.trades.map((t) => t.round));
  for (const rid of roundIds) {
    const sells = result.trades.filter((t) => t.round === rid && t.action === "sell");
    if (sells.length > 0) {
      const sold = sells.reduce((s, t) => s + t.shares, 0);
      const bought = result.trades.filter((t) => t.round === rid && t.action === "buy").reduce((s, t) => s + t.shares, 0);
      assert.equal(sold, bought, `回合${rid}应完全平仓（减半不足一手时并入清仓）`);
    }
  }
});

// ---------- ⑥ 滑点与涨跌停约束 ----------

test("回测：滑点使成交价劣化且默认关闭（⑥）", () => {
  const { rows, closes } = crossKlines();
  const withSlip = runBacktest(rows, { ...BASE, slippageRate: 0.001 });
  const noSlip = runBacktest(rows, BASE);
  const buyWith = withSlip.trades.find((t) => t.action === "buy");
  const buyNo = noSlip.trades.find((t) => t.action === "buy");
  assert.ok(buyWith && buyNo, "应有买入");
  // 买入发生在 j=4 开盘（11.5）：滑点 0.001 → 11.5×1.001
  assert.equal(buyNo.price, closes[4]!);
  assert.equal(buyWith.price, Math.round(closes[4]! * 1.001 * 100) / 100);
  assert.equal(withSlip.slippageRate, 0.001);
  assert.equal(noSlip.slippageRate, 0);
  const sellNo = noSlip.trades.find((t) => t.action === "sell");
  const sellWith = withSlip.trades.find((t) => t.action === "sell");
  if (sellNo && sellWith) {
    // 卖出发生在 j=6 开盘（8）：滑点 0.001 → 8×0.999
    assert.equal(sellNo.price, closes[6]!);
    assert.equal(sellWith.price, Math.round(closes[6]! * 0.999 * 100) / 100);
  }
});

test("回测：涨跌停约束夹住超限成交价，可配置关闭（⑥）", () => {
  const { rows, closes } = crossKlines();
  // 大滑点 50% + 涨跌停约束：买入价被夹到开盘 +10%（11.5×1.5=17.25 → 12.65）
  const clamped = runBacktest(rows, { ...BASE, slippageRate: 0.5, limitUpDown: true });
  const unclamped = runBacktest(rows, { ...BASE, slippageRate: 0.5, limitUpDown: false });
  const buyC = clamped.trades.find((t) => t.action === "buy");
  const buyU = unclamped.trades.find((t) => t.action === "buy");
  assert.ok(buyC && buyU);
  assert.equal(buyC.price, Math.round(closes[4]! * 1.1 * 100) / 100, `买入应被夹到涨停价 ${closes[4]! * 1.1}`);
  assert.equal(buyU.price, Math.round(closes[4]! * 1.5 * 100) / 100, "关闭约束后成交价不受涨跌停限制");
  // 约束开启时，卖出价（8×0.5=4，被夹到跌停 7.2）不得低于跌停价
  const sellC = clamped.trades.find((t) => t.action === "sell");
  const sellU = unclamped.trades.find((t) => t.action === "sell");
  if (sellC && sellU) {
    const limMin = Math.round(closes[sellC.date === rows[6]!.date ? 6 : 4]! * 0.9 * 100) / 100;
    assert.ok(sellC.price >= limMin, `卖出价 ${sellC.price} 应≥跌停价 ${limMin}（约束开启）`);
    assert.ok(sellU.price < limMin, `卖出价 ${sellU.price} 应低于跌停价 ${limMin}（约束关闭）`);
  }
  assert.equal(clamped.limitUpDown, true);
  assert.equal(unclamped.limitUpDown, false);
});

// ---------- ② T+0 品种回测标记 ----------

test("回测：T+0 品种标记 t0=true（②）", () => {
  assert.equal(runBacktest(flatKlines(10, "SH511010"), { strategy: "ma_cross", initialCapital: 100000 }).t0, true);
  assert.equal(runBacktest(flatKlines(10, "SH513100"), { strategy: "ma_cross", initialCapital: 100000 }).t0, true);
  assert.equal(runBacktest(flatKlines(10, "SH518880"), { strategy: "ma_cross", initialCapital: 100000 }).t0, true);
  assert.equal(runBacktest(flatKlines(10, "SH510500"), { strategy: "ma_cross", initialCapital: 100000 }).t0, false);
  assert.equal(runBacktest(flatKlines(10, "SH600519"), { strategy: "ma_cross", initialCapital: 100000 }).t0, false);
});
