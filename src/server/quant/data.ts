/**
 * 量化数据 SDK（Q1，contract-v1）
 * ================================
 * 策略团队的唯一进程内数据面（A 形态：JS 内置策略直接 import）。
 * 薄封装复用现有服务层（getStoredKlines/applyAdjust/syncKlines/akshare 客户端），
 * **不新建数据管道**。
 *
 * 边界铁律（契约 §8，PM 定稿）：
 * - 策略模块只可 import 本文件的 `data`（即 `data.klines/factors/meta/...`）；
 * - 不得直连 sqlite（src/server/db.ts）与不得直连侧车 HTTP（src/server/akshare.ts）；
 * - 本 SDK 为只读消费 + 常量：不写任何业务表（SQLite 单一写入方语义不变）。
 *
 * 错误与降级（契约 §7）：参数非法/越界抛 HttpError(400|422|404)；
 * 上游/侧车降级返回 { ok:false, degraded:true, reason }，绝不虚造数据。
 *
 * 涨跌停（契约 §6）：股票与 ETF 两张表分开，limitPriceOf 按 assetType 选表；
 * ETF 涨跌停按现价规则常量化，实测若与交易所规则有出入以后续数据修正为准。
 */

import { HttpError, normalizeCode } from "../../shared/codes.js";
import { isValidCalendarDate } from "../index.js";
import type { KlineRow, Kline, KlineSyncResult } from "../../shared/types.js";
import { getDb } from "../db.js";
import { getStoredKlines, syncKlines, applyAdjust, type KlineAdjust } from "../klines.js";
import {
  fetchTradeDates,
  httpFetchFactor,
  type FactorRecord,
} from "../akshare.js";
import { listRiskRules, type RiskRuleRow } from "../risk.js";
import { NEW_STOCK_MIN_DAYS } from "../scan.js";
import {
  KLINE_MAX_COUNT,
  assetTypeOf,
  boardOf,
} from "./assetType.js";
import { SIDECAR_TIMEOUT_MS, sidecarTimeoutFor } from "./sidecarTimeouts.js";

// ---------------------------------------------------------------------------
// 契约版本与出参类型
// ---------------------------------------------------------------------------

/** 契约版本（contract-v1；破坏性变更按 deprecation 周期升版） */
export const CONTRACT_VERSION = "contract-v1";

/** 涨跌停价（四舍五入到分） */
export interface LimitPricePair {
  limitUpPrice: number;
  limitDownPrice: number;
}

/** klines 出参（ok:true：返回行；degraded:true 表示同步失败、本地行可能过期/不完整） */
export interface KlinesResult {
  ok: true;
  /**
   * false = 同步成功（或本地行数已满足请求，未触发同步）；
   * true = 本地有行但同步失败（部分数据可能过期/不完整，reason 说明原因）。
   * Q2 增补二：qfq/hf 口径下因子回填未完成（factorNote 非 updated:*）同样 degraded:true——
   * 复权口径依赖因子，因子缺失会导致价格口径错误，违反「静默降级显式化」不允许静默吞。
   */
  degraded: boolean;
  code: string;
  adjust: KlineAdjust;
  /** date 升序 */
  rows: KlineRow[];
  /** degraded=true 时的人读原因（同步失败/因子回填未完成）；degraded=false 时恒为 undefined */
  reason?: string;
  /**
   * Q2 增补二：因子回填结果透出（updated:N / skipped:reason / error:msg）。
   * 信封级单值（syncKlines 末次回填的 summary）；qfq/hf 口径回填未完成时随 degraded+reason
   * 显式暴露，none 口径仅透出不降级（hermetic 测试语义：替身注入无因子源属预期）。
   */
  factorNote: string | null;
}

/** klines 出参（ok:false：本地无可用行且同步失败，无法满足请求） */
export interface KlinesDegradedResult {
  ok: false;
  degraded: true;
  code: string;
  adjust: KlineAdjust;
  rows: [];
  reason: string;
}

/** factors 出参（ok:true） */
export interface FactorsResult {
  ok: true;
  degraded: false;
  code: string;
  /** date 升序（httpFetchFactor 返回序保持；上游本身升序） */
  factors: { date: string; adj_factor: number }[];
}

/** meta 出参 */
export type MetaResult =
  | {
      ok: true;
      degraded: false;
      meta: QuantMeta;
    }
  | { ok: false; degraded: true; reason: string; notFound?: boolean };

/** 单只证券元数据（契约 §4） */
export interface QuantMeta {
  code: string;
  name: string | null;
  assetType: "stock" | "etf";
  board: "main" | "chinext" | "star" | "bse";
  isST: boolean;
  listDate: string | null;
  swIndustry: string | null; // 申万一级行业：预留字段，数据源后补，本批恒 null
  totalShares: number | null; // 预留
  floatShares: number | null; // 预留
  eps: number | null; // P2 财务字段预留位，本批不实现
  /** ETF 因子事件两级标注（Q2 增补三）：「拆分口径已核…」/「待公告终核…」/
   *  「因子可信度待核…」；个股行为 null。源头为 stock_meta.note 列。 */
  note: string | null;
  /** 费率（W2.5 择优规则依赖）：字段预留、源待接——源实测无费率数据，恒 null 直至接入 */
  expenseRatio: number | null;
  /** 跟踪误差（W2.5 择优规则依赖）：字段预留、源待接——源实测无该数据，恒 null 直至接入 */
  trackingError: number | null;
}

/** tradeDates 出参 */
export type TradeDatesResult =
  | { ok: true; degraded: false; tradeDates: string[] }
  | { ok: false; degraded: true; reason: string };

/** limitPool 四接口出参（ok:true 时 data 为侧车原始 data） */
export type SidecarResult =
  | { ok: true; degraded: false; data: unknown }
  | { ok: false; degraded: true; reason: string };

/** riskContext 出参（契约 §9 对象映射口径；不含持仓明细） */
export interface RiskContextResult {
  ok: true;
  degraded: false;
  /** 规则名 → { enabled, params }（契约定稿：按名 key 的对象映射，与契约示例同构） */
  rules: Record<string, { enabled: boolean; params: Record<string, number> }>;
  blacklist: {
    st: boolean;
    newStockMinDays: number;
    bse: boolean;
  };
}

/** riskContext 降级出参（规则不可得 = 读不到 ≠ 没有规则，绝不空规则当无规则） */
export interface RiskContextDegradedResult {
  ok: false;
  degraded: true;
  reason: string;
}

// ---------------------------------------------------------------------------
// data.klines
// ---------------------------------------------------------------------------

export interface KlinesOptions {
  /** 取最近 count 根（返回仍为升序）；默认 250，上限 KLINE_MAX_COUNT=1600 */
  count?: number;
  /** 复权参数，默认 none */
  adjust?: KlineAdjust;
  /**
   * 测试注入：K 线数据源替身（默认真实 stock-api）。
   * 与 syncKlines 的 fetchKlines 注入点同构。
   */
  fetchKlines?: Parameters<typeof syncKlines>[1] extends infer O
    ? O extends { fetchKlines?: infer F }
      ? F
      : never
    : never;
}

/**
 * 真实日历日校验（与 index.ts isValidCalendarDate 同口径）：
 * YYYY-MM-DD 且 Date.parse 回写比对一致（拦 2026-13-99 / 2026-02-31 等滚动日期）。
 */
function isValidQuantDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === s;
}

/**
 * 规范化 A 股代码（meta 域口径，兼容侧车/stock_meta 的 BJ 前缀）：
 * - SH/SZ 6 位（normalizeCode 主口径）；
 * - BJ 8xxxxx/4xxxxx/92xxxx（北交所）：normalizeCode 不识 BJ 前缀（市场枚举无 BJ），
 *   但 stock_meta 侧车返回 BJ 前缀码，量化契约必须能识别——这里做宽松校验：
 *   显式 BJ 前缀 + 6 位数字直接放行（boardOf/bse 识别）。
 * 返回 null = 非法代码（调用方 400）。
 */
function normalizeQuantCode(raw: string): string | null {
  const s = String(raw ?? "").trim().toUpperCase();
  if (/^BJ\d{6}$/.test(s)) return s;
  const norm = normalizeCode(raw);
  if (!norm) return null;
  // 量化契约范围仅 A 股（SH/SZ/BJ 6 位）：HK/US 代码非法（涨跌停/因子/limitPool 均 A 股概念）
  return /^(SH|SZ|BJ)\d{6}$/.test(norm.code) ? norm.code : null;
}

/**
 * 日K（含按需同步 + 复权）：
 * 1) count 合法性（1~1600，非法抛 400）；
 * 2) 本地已有 >= count 根时直接读库（不触发网络）；
 * 3) 否则 syncKlines(count) 增量拉取（单次上限 1600）；
 * 4) getStoredKlines(limit) 先取最近 N 根再反转的契约保持（升序返回）；
 * 5) applyAdjust 现算复权（none 原样 / hf ×该行因子 / qfq ×因子/最新因子）。
 *
 * 同步失败降级口径（契约 §2，PM 复检定稿）：
 * - 部分行返回（本地有行、同步失败）→ ok:true + degraded:true + reason（数据可能过期/不完整，
 *   消费方必须检查 degraded 再决定是否可用于信号）；
 * - 无可用行（本地 0 行且同步失败）→ ok:false + degraded:true + reason（不返回空成功）；
 * - 同步成功（或本地已够数无需同步）→ ok:true + degraded:false。
 */
async function klines(
  code: string,
  options: KlinesOptions = {},
): Promise<KlinesResult | KlinesDegradedResult> {
  const norm = normalizeQuantCode(code);
  if (!norm) throw new HttpError(400, `无效的股票代码：${code}`);
  // adjust 类型为 KlineAdjust | undefined（编译期即窄化，非法字符串进不来）
  const adjust = options.adjust ?? "none";
  const rawCount = options.count;
  if (rawCount != null && (!Number.isFinite(rawCount) || !Number.isInteger(rawCount) || rawCount < 1)) {
    throw new HttpError(400, `非法的 count 参数：${String(rawCount)}（应为正整数）`);
  }
  const count = Math.min(rawCount ?? 250, KLINE_MAX_COUNT);
  if (rawCount != null && rawCount > KLINE_MAX_COUNT) {
    throw new HttpError(
      400,
      `count 超出契约上限：${rawCount} > ${KLINE_MAX_COUNT}（上游单次实测上限 2001，契约留余量定 ${KLINE_MAX_COUNT}）`,
    );
  }

  const db = getDb();
  const existing = db
    .prepare("SELECT COUNT(*) AS n FROM kline_day WHERE code = ?")
    .get(norm) as { n: number };
  let syncError: string | null = null;
  let syncRes: KlineSyncResult | null = null;
  if ((existing?.n ?? 0) < count) {
    try {
      syncRes = await syncKlines(norm, { count, fetchKlines: options.fetchKlines });
    } catch (err) {
      // 同步失败不炸读取：本地有多少给多少（数据不虚造），但必须显式 degraded
      syncError = String((err as Error).message ?? err);
    }
  }

  const rowsRaw = getStoredKlines(norm, count);
  const rows = applyAdjust(rowsRaw, adjust);
  if (rows.length === 0) {
    // 本地 0 行且（同步失败或上游无数据）：无可用行 → ok:false，绝不空成功
    return {
      ok: false,
      degraded: true,
      code: norm,
      adjust,
      rows: [],
      reason: syncError
        ? `K线数据不可得：${norm}（本地无数据且同步失败：${syncError}）`
        : `K线数据不可得：${norm}（本地无数据）`,
    };
  }
  if (syncError != null) {
    // 部分行返回（同步失败）：数据可能过期/不完整，显式标注，消费方自行取舍
    return { ok: true, degraded: true, code: norm, adjust, rows, reason: `同步失败，返回本地存量（可能过期/不完整）：${syncError}`, factorNote: syncRes?.factorNote ?? null };
  }
  // Q2 增补二：因子回填结果显式透出，不再静默吞——qfq/hf 口径逐行检查因子覆盖，
  // 缺因子行>0 即回填未完成（applyAdjust 对缺因子行跳过缩放，qfq 序列会原价/复权价
  // 混尺，价格口径可能失真），degraded:true+reason 显式暴露；none 口径仅透出 factorNote
  // 不降级（hermetic 测试语义：替身注入无因子源属预期，不算数据面故障）。
  const factorNote = syncRes?.factorNote ?? null;
  if (adjust !== "none") {
    const missing = rowsRaw.filter((r) => r.adjFactor == null).length;
    if (missing > 0) {
      return {
        ok: true,
        degraded: true,
        code: norm,
        adjust,
        rows,
        reason: `复权口径因子回填未完成：${missing}/${rowsRaw.length} 行缺因子${factorNote ? `（${factorNote}）` : ""}（价格口径可能失真，消费方据此决定可用性）`,
        factorNote,
      };
    }
  }
  return { ok: true, degraded: false, code: norm, adjust, rows, factorNote };
}

// ---------------------------------------------------------------------------
// data.factors
// ---------------------------------------------------------------------------

/**
 * 复权因子序列（侧车 /api/factors 转发，腾讯源首日锚定 1.0）。
 * from/to 可选闭区间（YYYY-MM-DD，非法格式 400）。
 */
async function factors(
  code: string,
  options: { from?: string; to?: string } = {},
): Promise<FactorsResult | { ok: false; degraded: true; reason: string }> {
  const norm = normalizeQuantCode(code);
  if (!norm) throw new HttpError(400, `无效的股票代码：${code}`);
  if (options.from != null && options.from !== "" && !isValidQuantDate(options.from)) {
    throw new HttpError(400, `非法的 from 参数：${options.from}（应为 YYYY-MM-DD）`);
  }
  if (options.to != null && options.to !== "" && !isValidQuantDate(options.to)) {
    throw new HttpError(400, `非法的 to 参数：${options.to}（应为 YYYY-MM-DD）`);
  }
  const r = await httpFetchFactor(norm, {
    start: options.from || undefined,
    end: options.to || undefined,
  });
  if (!r.ok) return { ok: false, degraded: true, reason: r.reason };
  return {
    ok: true,
    degraded: false,
    code: norm,
    factors: r.records.map((rec: FactorRecord) => ({ date: rec.date, adj_factor: rec.adjFactor })),
  };
}

// ---------------------------------------------------------------------------
// data.meta
// ---------------------------------------------------------------------------

/** stock_meta 一行（db 原始） */
interface StockMetaDbRow {
  code: string;
  name: string | null;
  list_date: string | null;
  is_st: number;
  note?: string | null;
  expense_ratio?: number | null;
  tracking_error?: number | null;
}

/**
 * 单只证券元数据（契约 §4）：
 * stock_meta 表 + 代码规则识别 assetType（etf 与 fund 分开：只判场内 ETF，
 * 场外基金本批不识别不输出 fund）/ board / isST。
 * 库内无此代码 → 404 语义（ok:false + reason，不虚造名称）。
 */
async function meta(code: string): Promise<MetaResult> {
  const norm = normalizeQuantCode(code);
  if (!norm) throw new HttpError(400, `无效的股票代码：${code}`);
  let row: StockMetaDbRow | undefined;
  try {
    row = getDb()
      .prepare("SELECT code, name, list_date, is_st, note, expense_ratio, tracking_error FROM stock_meta WHERE code = ?")
      .get(norm) as StockMetaDbRow | undefined;
  } catch {
    row = undefined; // 表不存在（极旧库）→ 走 404 降级，不崩
  }
  if (!row) {
    return {
      ok: false,
      degraded: true,
      notFound: true,
      reason: `stock_meta 无此代码：${norm}（404 语义；不凭代码虚造元数据）`,
    };
  }
  const assetType = assetTypeOf(norm);
  return {
    ok: true,
    degraded: false,
    meta: {
      code: norm,
      name: row.name ?? null,
      assetType,
      board: boardOf(norm),
      isST: Number(row.is_st) === 1,
      listDate: row.list_date ?? null,
      swIndustry: null, // 申万一级行业：数据源后补字段先预留（契约 §4）
      totalShares: null, // 预留
      floatShares: null, // 预留
      eps: null, // P2 财务字段预留位（归母净利润/营收同比，本批不实现）
      note: row.note ?? null, // ETF 因子事件两级标注（Q2 增补三）；个股行为 null
      expenseRatio: row.expense_ratio ?? null, // 字段预留、源待接（W2.5 择优规则依赖）
      trackingError: row.tracking_error ?? null, // 字段预留、源待接（W2.5 择优规则依赖）
    },
  };
}

// ---------------------------------------------------------------------------
// data.tradeDates
// ---------------------------------------------------------------------------

/** 交易日历（升序去重，from/to 可选闭区间过滤） */
async function tradeDates(
  options: { from?: string; to?: string } = {},
): Promise<TradeDatesResult> {
  if (options.from != null && options.from !== "" && !isValidQuantDate(options.from)) {
    throw new HttpError(400, `非法的 from 参数：${options.from}（应为 YYYY-MM-DD）`);
  }
  if (options.to != null && options.to !== "" && !isValidQuantDate(options.to)) {
    throw new HttpError(400, `非法的 to 参数：${options.to}（应为 YYYY-MM-DD）`);
  }
  const r = await fetchTradeDates();
  if (!r.ok) return { ok: false, degraded: true, reason: r.reason };
  let dates = r.tradeDates;
  if (options.from) dates = dates.filter((d) => d >= options.from!);
  if (options.to) dates = dates.filter((d) => d <= options.to!);
  return { ok: true, degraded: false, tradeDates: dates };
}

// ---------------------------------------------------------------------------
// data.limitPool / limitHeight / breakRate / themeMap（侧车四接口转发）
// ---------------------------------------------------------------------------

/** YYYYMMDD 日期参数解析（缺失 422、非法 400——与侧车语义对齐） */
function parseSidecarDate(date: string | undefined, fnName: string): string {
  if (date == null || String(date).trim() === "") {
    throw new HttpError(422, `${fnName} 缺少必填参数 date（YYYYMMDD）`);
  }
  const s = String(date).trim();
  if (!/^\d{8}$/.test(s)) {
    throw new HttpError(400, `${fnName} 非法的 date 参数：${s}（应为 YYYYMMDD）`);
  }
  return s;
}

/** 侧车 GET 信封转发（限池四接口；降级不抛、显式 ok:false） */
async function sidecarGet(path: string, params: Record<string, string>, api?: string): Promise<SidecarResult> {
  // URL 构造在 try 内（QA N4）：非法 env（如 AKSHARE_BASE_URL 非 URL）会让 new URL 抛
  // TypeError，绕过降级信封直抛给消费方——必须与网络错误同路降级。
  try {
    const { akshareBaseUrl } = await import("../akshare.js");
    const base = akshareBaseUrl();
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    // N3：分接口超时常量（themeMap 20s，其余 4s；未知名回退 4s）
    const timeoutMs = api ? sidecarTimeoutFor(api) : SIDECAR_TIMEOUT_MS;
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const reason =
        body && typeof body === "object" && typeof (body as { reason?: unknown }).reason === "string"
          ? ((body as { reason: string }).reason)
          : `侧车响应 ${res.status}`;
      return { ok: false, degraded: true, reason };
    }
    if (body && typeof body === "object" && (body as { ok?: unknown }).ok === true) {
      return { ok: true, degraded: false, data: (body as { data?: unknown }).data };
    }
    const reason =
      body && typeof body === "object" && typeof (body as { reason?: unknown }).reason === "string"
        ? ((body as { reason: string }).reason)
        : "侧车响应结构不符（ok!=true）";
    return { ok: false, degraded: true, reason };
  } catch (err) {
    return { ok: false, degraded: true, reason: `侧车不可达：${(err as Error).message ?? err}` };
  }
}

/** 涨停池（date=YYYYMMDD 必填） */
async function limitPool(date: string): Promise<SidecarResult> {
  return sidecarGet("/limit-pool", { date: parseSidecarDate(date, "limitPool") }, "limitPool");
}

/** 连板高度分布 */
async function limitHeight(date: string): Promise<SidecarResult> {
  return sidecarGet("/limit-height", { date: parseSidecarDate(date, "limitHeight") }, "limitHeight");
}

/** 炸板率 */
async function breakRate(date: string): Promise<SidecarResult> {
  return sidecarGet("/break-rate", { date: parseSidecarDate(date, "breakRate") }, "breakRate");
}

/** 题材/行业板块 */
async function themeMap(date: string): Promise<SidecarResult> {
  return sidecarGet("/theme-map", { date: parseSidecarDate(date, "themeMap") }, "themeMap");
}

// ---------------------------------------------------------------------------
// data.riskContext（策略维度；不含持仓明细——PM 定稿）
// ---------------------------------------------------------------------------

/**
 * 六规则当前生效值 + 黑名单口径（ST/次新/北交所）。契约 §9 定稿：rules 为按规则名 key 的
 * 对象映射（与契约示例同构；消费方按名取值，键序不承诺）。
 * 只读 risk_rules（listRiskRules 为纯读路径，缺行回退默认），不落库不写库。
 * 规则不可得（表缺失/读取异常）→ 显式降级 ok:false/degraded:true/reason——
 * 绝不把「读不到规则」表达成「没有规则」（首席官定稿：禁止空规则当无规则）。
 */
async function riskContext(): Promise<RiskContextResult | RiskContextDegradedResult> {
  let rules: Record<string, { enabled: boolean; params: Record<string, number> }>;
  try {
    rules = {};
    for (const rule of listRiskRules()) {
      rules[rule.name] = { enabled: rule.enabled, params: rule.params };
    }
  } catch (err) {
    return {
      ok: false,
      degraded: true,
      reason: `risk_rules 规则不可得（表缺失/读取异常，非「无规则」）：${String((err as Error).message ?? err)}`,
    };
  }
  return {
    ok: true,
    degraded: false,
    rules,
    blacklist: {
      st: true,
      newStockMinDays: NEW_STOCK_MIN_DAYS,
      bse: true,
    },
  };
}

// ---------------------------------------------------------------------------
// 涨跌停价计算（契约 §6：股票/ETF 两张表分开）
// ---------------------------------------------------------------------------

/** ETF 涨跌幅常量（实测若与交易所规则有出入以后续数据修正为准） */
export const ETF_LIMIT_PCT_DEFAULT = 0.1; // 一般 ETF ±10%
export const ETF_LIMIT_PCT_DUAL_CREATION = 0.2; // 双创 ETF ±20%

/** 股票板块涨跌幅表（ST 特档仅主板） */
export const STOCK_LIMIT_PCT = {
  main: 0.1,
  chinext: 0.2,
  star: 0.2,
  bse: 0.3,
  mainST: 0.05,
} as const;

const DUAL_CREATION_NAME_RE = /创业|科创|双创/;

/**
 * ETF 是否双创档（创业板/科创板 ETF）：
 * 名称含「创业/科创/双创」关键词判定；名称缺失时保守按一般档（不虚造）。
 */
export function isDualCreationEtf(name: string | null | undefined): boolean {
  if (name == null) return false;
  return DUAL_CREATION_NAME_RE.test(name);
}

/**
 * 涨跌停价计算（进契约的唯一函数，四舍五入到分）：
 * - stock：主板 ±10%（ST ±5%）/ 创业板 ±20% / 科创板 ±20% / 北交所 ±30%；
 * - etf：一般 ±10%，双创 ETF ±20%（name 判定；名称缺失保守按一般档）；
 * - 其它 assetType（fund/index，本批不识别）→ 400。
 * @param code 规范码
 * @param prevClose 昨收盘价（元，>0）
 * @param opts.isST 是否 ST（股票表主板特档 ±5%）
 * @param opts.assetType 品种类型（默认按代码规则识别）
 * @param opts.name 证券简称（双创 ETF 判定用）
 */
export function limitPriceOf(
  code: string,
  prevClose: number,
  opts: { isST?: boolean; assetType?: "stock" | "etf"; name?: string | null } = {},
): LimitPricePair {
  const norm = normalizeQuantCode(code);
  if (!norm) throw new HttpError(400, `无效的股票代码：${code}`);
  if (!Number.isFinite(prevClose) || prevClose <= 0) {
    throw new HttpError(400, `非法的昨收盘价：${prevClose}（应为正数）`);
  }
  const assetType = opts.assetType ?? assetTypeOf(norm);
  let pct: number;
  if (assetType === "etf") {
    pct = isDualCreationEtf(opts.name ?? null) ? ETF_LIMIT_PCT_DUAL_CREATION : ETF_LIMIT_PCT_DEFAULT;
  } else {
    const board = boardOf(norm);
    const st = opts.isST === true;
    if (board === "chinext" || board === "star") {
      pct = STOCK_LIMIT_PCT.chinext; // 双创无 ST 特档（注册制后统一 20%）
    } else if (board === "bse") {
      pct = STOCK_LIMIT_PCT.bse;
    } else {
      pct = st ? STOCK_LIMIT_PCT.mainST : STOCK_LIMIT_PCT.main;
    }
  }
  const round2 = (n: number) => Math.round(n * 100) / 100;
  return {
    limitUpPrice: round2(prevClose * (1 + pct)),
    limitDownPrice: round2(prevClose * (1 - pct)),
  };
}

/** data 面板（策略模块唯一 import 面） */
export const data = {
  klines,
  factors,
  meta,
  tradeDates,
  limitPool,
  limitHeight,
  breakRate,
  themeMap,
  riskContext,
} as const;

export type { KlineAdjust, KlineRow, FactorRecord, RiskRuleRow, Kline };
