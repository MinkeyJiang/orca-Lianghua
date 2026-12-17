/**
 * Q1 费率与回测口径常量单测（docs/contracts/backtest-defaults.md 定稿值）
 * ================================
 * - backtestDefaults.ts 常量与文档表逐项对齐（本批只落常量，引擎接线排 Q3）；
 * - 文档存在性与常量互证。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BACKTEST_DEFAULTS,
  INITIAL_CAPITAL,
  STOCK_COMMISSION_RATE,
  STOCK_MIN_COMMISSION,
  STAMP_TAX_RATE,
  ETF_FEE_RATE,
  SLIPPAGE_RATE,
  ENFORCE_T1,
  LOT_SIZE,
  STOCK_BUY_MIN,
  SINGLE_POSITION_PCT,
  SINGLE_POSITION_PCT_COMPARE,
  MAX_MONTHLY_TRADES,
  MIN_LOT_EQUITY_CHECK,
  DEFAULT_ADJUST,
  LOOKAHEAD_TOLERANCE,
} from "../src/server/quant/backtestDefaults.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOC = path.join(REPO_ROOT, "docs", "contracts", "backtest-defaults.md");

test("费率：初始资金 10000 元", () => {
  assert.equal(INITIAL_CAPITAL, 10000);
  assert.equal(BACKTEST_DEFAULTS.initialCapital, 10000);
});

test("费率：股票佣金万2.5 单笔最低 5 元", () => {
  assert.equal(STOCK_COMMISSION_RATE, 0.00025);
  assert.equal(STOCK_MIN_COMMISSION, 5);
});

test("费率：卖出印花税万5（仅股票），ETF 费率 0", () => {
  assert.equal(STAMP_TAX_RATE, 0.0005);
  assert.equal(ETF_FEE_RATE, 0);
});

test("费率：滑点 0.2%", () => {
  assert.equal(SLIPPAGE_RATE, 0.002);
});

test("交易制度：T+1 强制 + 整手 100 + A 股首笔 200 股", () => {
  assert.equal(ENFORCE_T1, true);
  assert.equal(LOT_SIZE, 100);
  assert.equal(STOCK_BUY_MIN, 200);
});

test("仓位与频率：单票 25%（50% 对比档）、月交易 ≤8 次（买入回合口径，R2.4）", () => {
  assert.equal(SINGLE_POSITION_PCT, 0.25);
  assert.equal(SINGLE_POSITION_PCT_COMPARE, 0.5);
  assert.equal(MAX_MONTHLY_TRADES, 8);
});

test("仓位与频率：MIN_LOT_EQUITY_CHECK 常量落库（QA N1d，文档-源码一致；Q3 引擎接线）", () => {
  // QA N1d：backtest-defaults.md 已列此常量，源码此前缺导出（文档幻影）——现落常量使文档-源码一致
  assert.equal(MIN_LOT_EQUITY_CHECK, true);
  assert.equal(BACKTEST_DEFAULTS.minLotEquityCheck, true);
  // 语义：整手成仓权益校验开关（买不起最小 1 手 → 信号丢弃），本批仅落常量，Q3 引擎接线消费
});

test("价格口径：qfq 默认 + 未来函数 0 容忍", () => {
  assert.equal(DEFAULT_ADJUST, "qfq");
  assert.equal(LOOKAHEAD_TOLERANCE, 0);
});

test("费率：BACKTEST_DEFAULTS 总览快照与单项常量一致（结构化镜像不漂移）", () => {
  assert.deepEqual(BACKTEST_DEFAULTS, {
    initialCapital: 10000,
    stockCommissionRate: 0.00025,
    stockMinCommission: 5,
    stampTaxRate: 0.0005,
    etfFeeRate: 0,
    slippageRate: 0.002,
    enforceT1: true,
    lotSize: 100,
    stockBuyMin: 200,
    singlePositionPct: 0.25,
    singlePositionPctCompare: 0.5,
    maxMonthlyTrades: 8,
    defaultAdjust: "qfq",
    lookaheadTolerance: 0,
    minLotEquityCheck: true,
  });
});

test("费率：常量与现有引擎费率默认一致（万2.5/万5/最低5元，ETF 全免）", async () => {
  // 与 src/server/backtest.ts 注释口径互证（①：股票=佣金万2.5最低5元+卖出印花税万5；ETF 全免）
  const engineSrc = fs.readFileSync(path.join(REPO_ROOT, "src/server/backtest.ts"), "utf8");
  assert.match(engineSrc, /万2\.5|0\.00025/, "引擎应声明股票佣金万2.5档");
  assert.match(engineSrc, /万 5|万5|0\.0005/, "引擎应声明卖出印花税万5");
});

test("费率：回测口径文档存在且与常量同源（含 R2.4 买入回合计数口径）", () => {
  assert.ok(fs.existsSync(DOC), "docs/contracts/backtest-defaults.md 必须存在");
  const doc = fs.readFileSync(DOC, "utf8");
  assert.ok(doc.includes("10000"), "文档应写初始 10000 元");
  assert.ok(doc.includes("0.2%"), "文档应写滑点 0.2%");
  assert.ok(doc.includes("8 次/月"), "文档应写月交易 ≤8 次");
  assert.ok(doc.includes("T+1 强制"), "文档应写 T+1 强制");
  // R2.4 口径（首席官复核补充）：MAX_MONTHLY_TRADES 按买入回合计；与 risk_rules 笔数口径并行取更严
  assert.ok(doc.includes("R2.4"), "文档应标注 R2.4 月交易计数口径");
  assert.ok(doc.includes("买入回合"), "文档应写明买入回合口径");
  assert.ok(doc.includes("取更严"), "文档应写明两口径并行时取更严");
});
