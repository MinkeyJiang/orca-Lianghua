type KlineRowLike = {
  date: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume?: number;
  /** 成交额（元；部分源可得，如腾讯 tx 源 amount 列）——可得才写，不可得为 undefined 不虚造 */
  amount?: number;
  source?: string;
};

type StockQuoteLike = {
  name: string;
  code: string;
  now: number;
  low: number;
  high: number;
  /** 0.01 means 1% */
  percent: number;
  yesterday: number;
  source?: string;
};

export type Stock = StockQuoteLike;
export type Kline = KlineRowLike;

/** A position record, entirely user-entered. */
export interface Position {
  id: number;
  /** Normalized stock code, e.g. SH510500 / SZ000651 / HK00700 / USAAPL */
  code: string;
  /** Stock name; filled from live quote when empty. */
  name: string;
  /** Number of shares held. */
  quantity: number;
  /** Average cost per share (in the stock's own currency). */
  costPrice: number;
  /** Optional purchase date, YYYY-MM-DD. */
  buyDate: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PositionInput = {
  code: string;
  name?: string;
  quantity: number;
  costPrice: number;
  buyDate?: string | null;
  note?: string | null;
};

/** A watchlist entry (关注). */
export interface WatchItem {
  id: number;
  code: string;
  name: string;
  createdAt: string;
}

/** Position joined with its live quote for the dashboard table. */
export interface PositionWithQuote extends Position {
  quote: Stock | null;
  /** quantity * quote.now */
  marketValue: number | null;
  /** marketValue - quantity * costPrice */
  pnl: number | null;
  /** pnl / (quantity * costPrice) */
  pnlPercent: number | null;
  /** marketValue / total market value of all quoted positions */
  weightPercent: number | null;
}

export interface PortfolioSummary {
  /**
   * T09（C09-1）：仅当至少一行已估值时为已估值部分合计（缺价行不计入、不加零）；
   * 全量未知（零行可估且持仓非空）→ null（不得冒充 0）。
   */
  totalMarketValue: number | null;
  totalCost: number;
  /**
   * T09（C09-1 缺价不制造亏损）：仅当全部持仓都有报价时为数值；
   * 部分缺价/全量未知 → null + missingReason（禁止缺值加零算出假亏损，E11）。
   */
  totalPnl: number | null;
  totalPnlPercent: number | null;
  /** Codes that failed to fetch a live quote. */
  missingQuoteCodes: string[];
  /**
   * T09：总盈亏为 null 时的原因（PARTIAL_QUOTES=部分缺价 / ALL_QUOTES_MISSING=全量未知；
   * null=全量可估）。数据不虚造：缺价显式分列。
   */
  missingReason: "PARTIAL_QUOTES" | "ALL_QUOTES_MISSING" | null;
  /** 审计留痕（R09 §5：估值可回溯）：参与估值行 / 缺价行 / 口径标志。 */
  valuation: {
    valuedCodes: string[];
    missingCodes: string[];
    estimatedCount: number;
    missingCount: number;
    allKnown: boolean;
  };
}

export interface PositionsResponse {
  positions: PositionWithQuote[];
  summary: PortfolioSummary;
}

/** 百分比字段单位约定：pnlPercent / totalPnlPercent / weightPercent 均为"已乘100的百分数"（5.89 表示 +5.89%）；stock-api 的 quote.percent 为小数（0.01 表示 1%）。前端展示时两者不可混用。 */

/** Normalized code rules enforced on input. */
export type Market = "SH" | "SZ" | "HK" | "US";

/** Day-K row as stored in SQLite. */
export interface KlineRow {
  code: string;
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  source: string | null;
  updatedAt: string;
  /** 后复权因子（上市首日归一为 1）；未入库时为 undefined */
  adjFactor?: number | null;
  /** 预计算的前复权价（可选缓存）；为 null/undefined 时由 adj_factor 现算 */
  qfqPrice?: number | null;
  /** 成交额（元；v8+ 新写入路径可得才落，存量行 NULL 不回填） */
  amount?: number | null;
}

export interface KlineSyncResult {
  code: string;
  fetched: number;
  inserted: number;
  updated: number;
  latestDate: string | null;
  rangeStart: string | null;
  rangeEnd: string | null;
  /** 批1a收尾（M1）：复权因子回填结果摘要（updated:N / skipped:reason / error:msg），仅诊断用 */
  factorNote?: string | null;
}

export interface KlineResponse {
  code: string;
  name: string | null;
  rows: KlineRow[];
  sync?: KlineSyncResult;
}
