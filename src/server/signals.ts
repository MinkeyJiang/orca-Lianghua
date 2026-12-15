import { evaluatePosition, type PositionRiskContext, type RuleSignal } from "../shared/rules.js";
import { buildPositionsView } from "./portfolio.js";

export interface PositionWithSignals {
  id: number;
  code: string;
  name: string;
  signals: RuleSignal[];
}

export interface RulesResponse {
  today: string;
  positions: PositionWithSignals[];
}

/**
 * 沪深交易所“今天”（③）：以北京时间（UTC+8）为基准的日历日。
 * 服务端可能跑在任意时区，用 UTC 毫秒 + 8h 折算，避免凌晨把“今天”算成昨天。
 */
export function beijingToday(now: Date = new Date()): string {
  return new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 把风控规则套到当前持仓上，逐条给出信号。 */
export async function buildRulesView(): Promise<RulesResponse> {
  const view = await buildPositionsView();
  const today = beijingToday();
  const positions = view.positions.map((p) => {
    const ctx: PositionRiskContext = {
      pnlPercent: p.pnlPercent,
      weightPercent: p.weightPercent,
      quantity: p.quantity,
      buyDate: p.buyDate,
      code: p.code,
      today,
    };
    return {
      id: p.id,
      code: p.code,
      name: p.quote?.name && p.quote.name !== "---" ? p.quote.name : p.name,
      signals: evaluatePosition(ctx),
    };
  });
  return { today, positions };
}
