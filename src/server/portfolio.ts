import type {
  PortfolioSummary,
  Position,
  PositionWithQuote,
  PositionsResponse,
  Stock,
} from "../shared/types.js";
import { getQuotes } from "./quotes.js";
import { listPositions } from "./positions.js";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Build the dashboard view: every position joined with its live quote,
 * plus portfolio totals. Positions whose quote failed keep null quote
 * fields and are reported in summary.missingQuoteCodes.
 */
export async function buildPositionsView(): Promise<PositionsResponse> {
  const positions: Position[] = listPositions();

  if (positions.length === 0) {
    return {
      positions: [],
      summary: {
        totalMarketValue: 0,
        totalCost: 0,
        totalPnl: 0,
        totalPnlPercent: 0,
        missingQuoteCodes: [],
      },
    };
  }

  const { quotes, failed } = await getQuotes(positions.map((p) => p.code));
  const quoteByCode = new Map<string, Stock>();
  for (const q of quotes) quoteByCode.set(q.code.toUpperCase(), q);

  const rows: PositionWithQuote[] = positions.map((p) => {
    const q = quoteByCode.get(p.code.toUpperCase()) ?? null;
    const cost = p.quantity * p.costPrice;
    const marketValue = q ? p.quantity * q.now : null;
    const pnl = marketValue != null ? marketValue - cost : null;
    const pnlPercent = pnl != null && cost > 0 ? pnl / cost : null;
    return {
      ...p,
      quote: q,
      marketValue: marketValue != null ? round2(marketValue) : null,
      pnl: pnl != null ? round2(pnl) : null,
      // 契约：pnlPercent 是"已乘100的百分数"（5.89 表示 +5.89%），保留两位小数
      pnlPercent: pnlPercent != null ? Math.round(pnlPercent * 10000) / 100 : null,
      weightPercent: null,
    };
  });

  const totalMarketValue = rows.reduce((acc, r) => acc + (r.marketValue ?? 0), 0);
  for (const r of rows) {
    r.weightPercent =
      r.marketValue != null && totalMarketValue > 0
        ? Math.round((r.marketValue / totalMarketValue) * 10000) / 100
        : null;
  }

  const totalCost = rows.reduce((acc, r) => acc + r.quantity * r.costPrice, 0);
  const totalPnl = totalMarketValue - totalCost;
  const summary: PortfolioSummary = {
    totalMarketValue: round2(totalMarketValue),
    totalCost: round2(totalCost),
    totalPnl: round2(totalPnl),
    totalPnlPercent: totalCost > 0 ? Math.round((totalPnl / totalCost) * 10000) / 100 : 0,
    missingQuoteCodes: failed,
  };

  return { positions: rows, summary };
}
