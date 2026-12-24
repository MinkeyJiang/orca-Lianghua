/**
 * 黄金账本（S2-T07 §2.6）—— 六场景夹具生成与账本核对（占位：实现随引擎接线）
 */

export const GOLDEN_SCENARIOS = [
  { name: "10-yuan-open", input: "10 元买入 200 股", assert: "成交价/费用/现金余额与 06 算例逐分一致" },
  { name: "same-day-trade", input: "日内买后卖", assert: "T+1 当日可售不增加（当日卖出被拒 T_PLUS_1）" },
  { name: "limit-up-buy", input: "涨停价委托", assert: "LIMIT_UP_BUY_REJECTED" },
  { name: "limit-down-sell", input: "跌停价委托", assert: "LIMIT_DOWN_SELL_REJECTED" },
  { name: "suspended", input: "无 K 线日", assert: "SUSPENDED" },
  { name: "monthly-cap", input: "第 9 回合买入", assert: "MONTHLY_CAP，信号降级仅观察" },
] as const;

export type GoldenScenarioName = (typeof GOLDEN_SCENARIOS)[number]["name"];
