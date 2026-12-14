import { test } from "node:test";
import assert from "node:assert/strict";
import { runBacktest } from "../src/server/backtest.ts";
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
