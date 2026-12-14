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

/** 把风控规则套到当前持仓上，逐条给出信号。 */
export async function buildRulesView(): Promise<RulesResponse> {
  const view = await buildPositionsView();
  const today = new Date().toISOString().slice(0, 10);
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
