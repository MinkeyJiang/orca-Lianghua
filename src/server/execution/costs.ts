/**
 * 统一撮合引擎（S2-T07，execution-v1）—— 费用模型与 cost_rule 读取
 * ================================
 * cost_rule 行结构（v16 append-only；调参只能 INSERT 新版本行）：
 * provider/commission_rate/min_commission/stamp_tax_rate/slippage_rate/etf_first_lot/stock_first_lot。
 * 默认值唯一来源 = backtestDefaults（契约 docs/contracts/backtest-defaults.md §5-1：
 * 引擎不得另写默认——SLIPPAGE_RATE=0.002 import 默认）。
 */

import { SLIPPAGE_RATE, LOT_SIZE, STOCK_BUY_MIN, MAX_MONTHLY_TRADES } from "../quant/backtestDefaults.js";

/** 单品种费用参数（cost_rule 行快照） */
export interface CostRuleRow {
  id: number;
  provider: string;
  commissionRate: number;
  minCommission: number;
  stampTaxRate: number;
  slippageRate: number;
  etfFirstLot: number;
  stockFirstLot: number;
}

export const DEFAULT_SLIPPAGE_RATE = SLIPPAGE_RATE;
export const EXEC_LOT_SIZE = LOT_SIZE;
export const EXEC_STOCK_BUY_MIN = STOCK_BUY_MIN;
export const EXEC_MAX_MONTHLY_ROUNDS = MAX_MONTHLY_TRADES;

/** 买入费用 = max(金额×佣金率, 最低佣金) */
export function buyFee(amount: number, c: Pick<CostRuleRow, "commissionRate" | "minCommission">): number {
  return round2(Math.max(amount * c.commissionRate, c.minCommission));
}

/** 卖出费用 = max(金额×佣金率, 最低佣金) + 金额×印花税率 */
export function sellFee(amount: number, c: Pick<CostRuleRow, "commissionRate" | "minCommission" | "stampTaxRate">): number {
  return round2(Math.max(amount * c.commissionRate, c.minCommission) + amount * c.stampTaxRate);
}

/** 滑点调整：买入取不利侧（×(1+s)），卖出取不利侧（×(1−s)） */
export function slipPrice(price: number, s: number, side: "buy" | "sell"): number {
  return side === "buy" ? price * (1 + s) : price * (1 - s);
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
