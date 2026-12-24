/**
 * S1-T09 · 首页持仓看板估值（C09-1/E11 修复：缺价不制造亏损）
 * =====================================================
 * E11 缺陷（修复前）：行级缺报价返回 null，汇总市值按缺值加零，成本仍取全部
 * → 两笔各成本 100、只有一笔报价市值 105 时，totalPnl = 105 - 200 = −95（假亏损）。
 *
 * 修复语义（04 R09 / C09-1；12 C09）：
 * - 行级：缺报价 → marketValue/pnl/pnlPercent = null（契约不变，前端已按 — 渲染）；
 * - 汇总市值：只合计已估值行（缺价行不计入、不加零冒充）；
 * - 汇总成本：仍取全部（成本不依赖行情，真实可得）；
 * - totalPnl：仅全部持仓可估时为数值（= totalMarketValue - totalCost，口径一致）；
 *   部分缺价 → null + missingReason="PARTIAL_QUOTES"；全量未知 → null + "ALL_QUOTES_MISSING"
 *   （已估值部分在行级正常显示 +5，总盈亏显式未知——数据不虚造）；
 * - 审计（R09 §5）：summary.valuation 留痕参与估值行/缺价行；
 * - 权重：分母=已估值市值合计（缺价行不摊权重）；
 * - 空持仓：零值真实语义（0）。
 *
 * 注入面（hermetic 夹具）：quotesFn/listPositionsFn 可注入；缺省生产实现。
 * A09 聚合端点（byCurrency/coverage/availableCash/riskVersion/gaps）见 exposures.ts。
 */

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

/** 注入面：行情获取函数（生产=getQuotes；夹具=纯函数不联网） */
export type QuotesFn = (codes: string[]) => Promise<{ quotes: Stock[]; failed: string[] }>;

export interface BuildPositionsViewDeps {
  quotesFn?: QuotesFn;
  listPositionsFn?: () => Position[];
}

/**
 * Build the dashboard view: every position joined with its live quote,
 * plus portfolio totals. Positions whose quote failed keep null quote
 * fields and are reported in summary.missingQuoteCodes.
 *
 * T09（C09-1）：summary.totalPnl 仅全量可估时为数值；缺价 → null + missingReason，
 * 已估值部分在行级正常算盈亏（禁止缺值加零的 −95 缺陷）。
 */
export async function buildPositionsView(deps: BuildPositionsViewDeps = {}): Promise<PositionsResponse> {
  const positions: Position[] = deps.listPositionsFn ? deps.listPositionsFn() : listPositions();
  const quotesFn: QuotesFn = deps.quotesFn ?? (getQuotes as unknown as QuotesFn);

  if (positions.length === 0) {
    return {
      positions: [],
      summary: {
        totalMarketValue: 0,
        totalCost: 0,
        totalPnl: 0,
        totalPnlPercent: 0,
        missingQuoteCodes: [],
        missingReason: null,
        valuation: { valuedCodes: [], missingCodes: [], estimatedCount: 0, missingCount: 0, allKnown: true },
      },
    };
  }

  const { quotes, failed } = await quotesFn(positions.map((p) => p.code));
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

  // C09-1：汇总市值只合计已估值行（缺价行不计入、不加零冒充已估值）
  const estimatedRows = rows.filter((r) => r.marketValue != null);
  const totalMarketValue = estimatedRows.reduce((acc, r) => acc + (r.marketValue as number), 0);
  for (const r of rows) {
    r.weightPercent =
      r.marketValue != null && totalMarketValue > 0
        ? Math.round((r.marketValue / totalMarketValue) * 10000) / 100
        : null;
  }

  const totalCost = rows.reduce((acc, r) => acc + r.quantity * r.costPrice, 0);
  const missingRows = rows.filter((r) => r.marketValue == null);
  const allKnown = missingRows.length === 0;
  // C09-1：totalPnl 仅全量可估时为数值（部分缺价 → null，缺价行不加零；
  // 成本仍取全部但只在全量可估时参与差值——部分缺价时总盈亏显式未知）
  const totalPnl: number | null = allKnown ? round2(totalMarketValue - totalCost) : null;
  const totalPnlPercent: number | null =
    allKnown && totalCost > 0
      ? Math.round(((totalMarketValue - totalCost) / totalCost) * 10000) / 100
      : allKnown && totalCost === 0
        ? 0
        : null;

  const summary: PortfolioSummary = {
    totalMarketValue: allKnown || estimatedRows.length > 0 ? round2(totalMarketValue) : null,
    totalCost: round2(totalCost),
    totalPnl,
    totalPnlPercent: totalPnlPercent ?? 0,
    missingQuoteCodes: failed,
    missingReason: allKnown ? null : missingRows.length === rows.length ? "ALL_QUOTES_MISSING" : "PARTIAL_QUOTES",
    valuation: {
      valuedCodes: estimatedRows.map((r) => r.code),
      missingCodes: missingRows.map((r) => r.code),
      estimatedCount: estimatedRows.length,
      missingCount: missingRows.length,
      allKnown,
    },
  };

  return { positions: rows, summary };
}
