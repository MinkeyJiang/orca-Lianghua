/**
 * S1-T09 · A09 GET /api/v2/exposures + C09 估值语义修复（R09：缺价不制造亏损）
 * =====================================================
 * 依据：04 R09+C09（按币种和行情覆盖率聚合，现金与持仓分列，固定纪律高于自定义配置）；
 * 07 A09（accountId、asOf → byCurrency、coverage、availableCash、riskVersion、gaps；
 * 200 部分估值，总盈亏 null；409 修改冲突；保留旧持仓编辑与 PUT /api/risk/rules/:name）；
 * 01 E11（portfolio.ts 行级缺报价返回 null，汇总市值按缺值加零，成本仍取全部 →
 * 两笔各成本 100 只有报价 105 会算出 −95 的缺陷；应显示已估值部分 +5、全量未知，按币种拆）；
 * 12 C09（部分 +5 与全量未知分列。无有效汇率不折算，缺现金不算总权益权重，审计可回溯）；
 * PM 拍板口径：现金未核=首页显示独立「现金未核」状态，不计入总权益权重。
 *
 * 估值语义（C09-1 缺价不制造亏损）：
 * - 行级：缺报价 → marketValue/pnl/pnlPercent = null（既有行为保留）；
 * - 汇总：totalMarketValue 只合计已估值行（缺价行不计入不加零）；
 *   totalCost 仍取全部（成本不依赖行情）；
 * - totalPnl 仅在全部持仓行都有报价时为数值；部分缺价/全量未知 → null + missingReason
 *   （PARTIAL_QUOTES / ALL_QUOTES_MISSING）——禁止「缺值加零 + 成本取全部」的 −95 缺陷；
 * - 审计（R09 §5）：summary.valuation 留痕哪些行参与估值、哪些缺价。
 *
 * 币种（C09-2）：SH/SZ → CNY，HK → HKD，US → USD（代码市场前缀映射，非行情源）；
 * 无有效汇率不折算（不造汇率）：跨币汇总仅在单币种或全部汇率可得时给出（CNY 基准）。
 *
 * 现金（C09-3）：本系统无现金账本数据源 → availableCash.status="UNKNOWN"（独立状态，
 * 不虚造 0）；缺现金不算总权益权重 → totalEquity=null、exposureBasis="POSITIONS_ONLY"。
 *
 * 风控（R09 原则：固定纪律高于自定义配置）：本模块只读规则版本（riskRulesDigest），
 * 风控规则估值侧应用（scan/advice/decisionGate 消费 risk_rules）不变；
 * PUT /api/risk/rules/:name 保留。
 *
 * 注入式设计：quotesFn/listPositionsFn/fxRates 可注入（hermetic 夹具；生产用默认实现）。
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
import { getDb } from "./db.js";
import { riskRulesDigest } from "./scanJobs.js";
import { marketOf } from "../shared/codes.js";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ---------------------------------------------------------------------------
// 币种映射（C09-2：代码市场前缀 → 币种；历史持仓无币种字段，按代码市场推导）
// ---------------------------------------------------------------------------

/** 市场前缀 → 币种（SH/SZ 人民币；HK 港元；US 美元）。未知前缀 null（显式未知，不虚造）。 */
export function currencyOf(code: string): string | null {
  const market = marketOf(code);
  if (market === "SH" || market === "SZ") return "CNY";
  if (market === "HK") return "HKD";
  if (market === "US") return "USD";
  return null;
}

/** 注入面：行情获取函数（生产=getQuotes；夹具=纯函数不联网） */
export type QuotesFn = (codes: string[]) => Promise<{ quotes: Stock[]; failed: string[] }>;

/** buildPositionsView 注入面（夹具注入；缺省生产实现） */
export interface BuildPositionsViewDeps {
  quotesFn?: QuotesFn;
  listPositionsFn?: () => Position[];
}

/**
 * 首页看板视图（T09 重写汇总语义）：
 * - 行级缺价保持 null（既有契约不变）；
 * - totalMarketValue 只合计已估值行（缺价行不加零、不冒充已估值）；
 * - totalPnl 仅全量可估时为数值，否则 null + missingReason（E11 修复核心）；
 * - summary.valuation 审计留痕（C09：估值计算可回溯）。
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

  // C09-1：只合计已估值行（缺价行不加零、不冒充已估值）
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
  // C09-1：totalPnl 仅全量可估时为数值（缺价行不计入不加零）；否则 null（禁止 −95 缺陷）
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
    missingQuoteCodes: rows.filter((r) => r.quote == null).map((r) => r.code),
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

// ---------------------------------------------------------------------------
// A09 GET /exposures 数据装配（路由层只做参数校验与 v2 信封包装）
// ---------------------------------------------------------------------------

/** 单币种桶（按币种聚合；缺价行计入 coverage 分母与 missingQuoteCodes） */
export interface CurrencyBucket {
  currency: string;
  /** 已估值市值合计（本币原值；桶内全缺 → null） */
  totalMarketValue: number | null;
  /** 成本合计（本币；成本不依赖行情，恒可得） */
  totalCost: number;
  /** 桶内盈亏：全部行有价 → 数值；部分/全缺 → null（不造亏损） */
  totalPnl: number | null;
  /** 行数（含缺价行） */
  positionCount: number;
  /** 桶级行情覆盖率：quoted=已估值行数 / total=全部行数 */
  coverage: { quoted: number; total: number };
  /** 缺价代码清单（审计可回溯） */
  missingQuoteCodes: string[];
}

/** A09 gaps 项（数据不虚造：缺什么显式列什么） */
export interface ExposureGap {
  kind: "QUOTE_MISSING" | "ALL_QUOTES_MISSING" | "FX_RATE_UNAVAILABLE" | "CASH_UNVERIFIED";
  code?: string;
  currency?: string;
  detail: string;
}

/** GET /api/v2/exposures 的 data 载荷（07 A09：byCurrency、coverage、availableCash、riskVersion、gaps） */
export interface ExposuresData {
  asOf: string;
  byCurrency: CurrencyBucket[];
  /** 行情覆盖率（全仓口径：quoted=已估值行 / expected=全部持仓行） */
  coverage: { quoted: number; expected: number };
  /** 现金：无现金数据源 → status="UNKNOWN" 独立状态（PM 口径：首页独立「现金未核」展示） */
  availableCash: { status: "UNKNOWN" | "VERIFIED"; amount: number | null; currency: string | null };
  /** 风控规则版本摘要（risk_rules 生效集 digest；PUT /api/risk/rules/:name 变更即变） */
  riskVersion: string;
  gaps: ExposureGap[];
  /** 跨币总市值：单币种（无需汇率）或汇率齐备（折算 CNY）才给；否则 null（不造汇率不加总异币原值） */
  totalMarketValue: number | null;
  /** 跨币总盈亏：全部行有价且跨币口径成立才给；否则 null */
  totalPnl: number | null;
  /** 折算基准币种（跨币汇总口径恒 CNY；单币种时为该币种） */
  fxBase: "CNY";
  /** 权重分母口径：现金未核不计入总权益 → POSITIONS_ONLY（显式） */
  exposureBasis: "POSITIONS_ONLY";
  /** 总权益（含现金口径）：现金未核 → null（缺现金不算总权益权重，不虚造） */
  totalEquity: number | null;
  /** 估值审计留痕：参与行/缺价行/缺汇率币种/口径标志 */
  valuation: {
    valuedCodes: string[];
    missingCodes: string[];
    currenciesUnknownFx: string[];
    allQuotesKnown: boolean;
    fxAvailable: boolean;
  };
}

/** buildExposures 注入面（缺省生产实现） */
export interface ExposuresDeps {
  quotesFn?: QuotesFn;
  listPositionsFn?: () => Position[];
  /** 可用汇率（currency → 兑 CNY；缺省=无汇率——不接新数据源，不造汇率） */
  fxRates?: Record<string, number>;
}

/** 北京时间今天（A09 asOf 缺省口径；与 signals.beijingToday 同语义独立实现） */
function beijingToday(now: Date = new Date()): string {
  return new Date(now.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** YYYY-MM-DD 真实日历日校验（与 index.ts isValidCalendarDate 同语义，独立零依赖；Date.parse 会把 2026-02-31 滚成 3 月，必须回写比对） */
export function isValidCalendarDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === s;
}

/**
 * A09 数据装配。C09 四场景对照：
 * - C09-1 部分缺价：已估值部分正常算盈亏；总盈亏仅全量可估时为数值，否则 null+missingReason；
 * - C09-2 币种：按代码前缀分桶；跨币汇总仅单币种或全部汇率可得（缺汇率 → gap 显式 + null）；
 * - C09-3 现金未核：availableCash.status="UNKNOWN"（独立状态）、totalEquity=null、
 *   exposureBasis="POSITIONS_ONLY"（缺现金不算总权益权重）；
 * - 审计：valuation 留痕参与行/缺价行/缺汇率币种；gaps 逐项显式。
 */
export async function buildExposures(opts: {
  asOf?: string;
  deps?: ExposuresDeps;
  /** 注入面直接透传（hermetic 夹具；优先级高于 deps 同名字段） */
  quotesFn?: QuotesFn;
  listPositionsFn?: () => Position[];
  fxRates?: Record<string, number>;
  db?: import("better-sqlite3").Database;
} = {}): Promise<ExposuresData> {
  const deps = opts.deps ?? {};
  const quotesFn = opts.quotesFn ?? deps.quotesFn ?? (getQuotes as unknown as QuotesFn);
  const listPositionsFn = opts.listPositionsFn ?? deps.listPositionsFn;
  const fxRatesOpt = opts.fxRates ?? deps.fxRates;
  const db = opts.db ?? getDb();
  const asOf = opts.asOf ?? beijingToday();

  const positions = listPositionsFn ? listPositionsFn() : listPositions();
  const gaps: ExposureGap[] = [];

  const quotes =
    positions.length === 0
      ? { quotes: [] as Stock[], failed: [] as string[] }
      : await quotesFn(positions.map((p) => p.code));
  const quoteByCode = new Map<string, Stock>();
  for (const q of quotes.quotes) quoteByCode.set(q.code.toUpperCase(), q);

  // 行级估值（与 buildPositionsView 同口径：缺价行 null、不计入合计）
  const rows = positions.map((p) => {
    const q = quoteByCode.get(p.code.toUpperCase()) ?? null;
    const cost = round2(p.quantity * p.costPrice);
    const marketValue = q ? round2(p.quantity * q.now) : null;
    return {
      code: p.code,
      currency: currencyOf(p.code),
      cost,
      marketValue,
      pnl: marketValue != null ? round2(marketValue - cost) : null,
    };
  });

  for (const r of rows) {
    if (r.marketValue == null) {
      gaps.push({
        kind: "QUOTE_MISSING",
        code: r.code,
        detail: `缺实时报价：市值/盈亏未估值（不计入合计，不加零冒充）`,
      });
    }
  }
  const allQuotesKnown = rows.length > 0 && rows.every((r) => r.marketValue != null);
  if (rows.length > 0 && !allQuotesKnown && rows.every((r) => r.marketValue == null)) {
    gaps.push({ kind: "ALL_QUOTES_MISSING", detail: "全部持仓缺报价：市值/盈亏全量未知分列（不冒充 0）" });
  }

  // 币种分桶（C09-2）：按代码前缀推导币种；未知前缀归 UNKNOWN 桶（不虚造币种）
  interface Acc {
    quoted: number;
    total: number;
    mv: number;
    costSum: number;
    pnl: number;
    allKnown: boolean;
    missing: string[];
  }
  const buckets = new Map<string, Acc>();
  for (const r of rows) {
    const cur = r.currency ?? "UNKNOWN";
    let b = buckets.get(cur);
    if (!b) {
      b = { quoted: 0, total: 0, mv: 0, costSum: 0, pnl: 0, allKnown: true, missing: [] };
      buckets.set(cur, b);
    }
    b.total += 1;
    b.costSum += r.cost;
    if (r.marketValue != null) {
      b.quoted += 1;
      b.mv += r.marketValue;
      if (r.pnl != null) b.pnl += r.pnl;
    } else {
      b.allKnown = false;
      b.missing.push(r.code);
    }
  }

  // 跨币折算口径（C09-2：无有效汇率不折算、不造汇率）
  const currencies = [...buckets.keys()];
  const nonCny = currencies.filter((c) => c !== "CNY" && c !== "UNKNOWN");
  const fxRates = fxRatesOpt ?? {};
  const currenciesUnknownFx = nonCny.filter((c) => {
    const v = fxRates[c];
    return !(typeof v === "number" && Number.isFinite(v) && v > 0);
  });
  const fxAvailable = currenciesUnknownFx.length === 0;
  const crossOk = currencies.length <= 1 || fxAvailable;
  if (!fxAvailable) {
    for (const c of currenciesUnknownFx) {
      gaps.push({
        kind: "FX_RATE_UNAVAILABLE",
        currency: c,
        detail: `缺 ${c}→CNY 有效汇率：不折算、不跨币汇总（不造汇率）`,
      });
    }
  }

  const byCurrency: CurrencyBucket[] = currencies.map((currency) => {
    const b = buckets.get(currency)!;
    return {
      currency,
      totalMarketValue: b.quoted > 0 ? round2(b.mv) : null,
      totalCost: round2(b.costSum),
      totalPnl: b.allKnown && b.quoted > 0 ? round2(b.pnl) : null,
      positionCount: b.total,
      coverage: { quoted: b.quoted, total: b.total },
      missingQuoteCodes: b.missing,
    };
  });

  // 汇总口径：
  // - 空持仓：零值真实语义（0）；
  // - 单币种：原币合计（唯一币种无需汇率，不造汇率）；totalPnl 仅全量可估时给；
  // - 多币种+汇率齐备：折算 CNY 汇总；
  // - 多币种缺汇率：跨币口径 null（gaps 显式列 FX_RATE_UNAVAILABLE）。
  // PM 终审 O-1（有持仓全缺价不冒充 0）：
  // - 空持仓：唯一允许 0 的场景（真实零语义，非缺失冒充）；
  // - 有持仓但零行可估值（全缺价）→ 顶层 null（与 byCurrency 桶同口径：桶级 quoted=0 → null）；
  //   修复前：跨币 crossOk=单币种分支 sumInCny(空已估值集)=0，顶层与桶级口径不一致（冒充归零）。
  const quotedRows = rows.filter((r) => r.marketValue != null);
  let totalMarketValue: number | null;
  let totalPnl: number | null;
  if (rows.length === 0) {
    totalMarketValue = 0; // 空持仓：零值真实语义（O-1 唯一允许 0 的场景）
    totalPnl = 0;
  } else if (quotedRows.length === 0) {
    totalMarketValue = null; // 有持仓但全缺价：无一行可估值 → null（不冒充 0；桶级同口径）
    totalPnl = null;
  } else if (crossOk) {
    totalMarketValue = round2(sumInCny(quotedRows.map((r) => ({ amount: r.marketValue as number, currency: r.currency })), fxRates));
    totalPnl = allQuotesKnown
      ? round2(sumInCny(rows.map((r) => ({ amount: r.pnl ?? 0, currency: r.currency })), fxRates))
      : null;
  } else {
    totalMarketValue = null;
    totalPnl = null;
  }

  // 现金（C09-3）：无现金账本数据源 → 显式 UNKNOWN（PM 口径：首页独立「现金未核」状态；
  // 不虚造 0、不计入总权益权重）
  const availableCash: ExposuresData["availableCash"] = { status: "UNKNOWN", amount: null, currency: null };
  gaps.push({
    kind: "CASH_UNVERIFIED",
    detail: "现金未核：无现金账本数据源，独立状态展示，不计入总权益权重（PM 口径）",
  });

  let riskVersion = "risk-rules:unavailable";
  try {
    riskVersion = `risk-rules:${riskRulesDigest(db)}`;
  } catch {
    // db 不可用：riskVersion 显式 unavailable（不虚造）
  }

  return {
    asOf,
    byCurrency,
    coverage: { quoted: quotedRows.length, expected: rows.length },
    availableCash,
    riskVersion,
    gaps,
    totalMarketValue,
    totalPnl,
    fxBase: "CNY",
    exposureBasis: "POSITIONS_ONLY",
    totalEquity: null, // 缺现金：含现金口径总权益不可得（不虚造）
    valuation: {
      valuedCodes: quotedRows.map((r) => r.code),
      missingCodes: rows.filter((r) => r.marketValue == null).map((r) => r.code),
      currenciesUnknownFx,
      allQuotesKnown: rows.length === 0 ? true : allQuotesKnown,
      fxAvailable,
    },
  };
}

/** 折算求和：CNY（或未知币）原值直加；其它币种 × 注入汇率（汇率缺失时调用方已挡，不虚造） */
function sumInCny(rows: { amount: number; currency: string | null }[], fx: Record<string, number>): number {
  let sum = 0;
  for (const r of rows) {
    if (r.currency === "CNY" || r.currency == null) {
      sum += r.amount;
    } else {
      const rate = fx[r.currency];
      if (typeof rate === "number" && Number.isFinite(rate)) sum += r.amount * rate;
    }
  }
  return sum;
}
