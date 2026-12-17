/**
 * assetType / board 识别规则（contract-v1 §4，Q1 定稿）
 * ================================
 * - assetType 枚举：stock | etf | fund | index（etf 与 fund 是两个枚举值，不得混用——首席官定稿）；
 * - 本批只识别场内 ETF 与股票；场外 fund 不识别（基金行情数据源补齐排 Q2，
 *   识别到前 data.meta 不输出 fund）；
 * - 场内 ETF 代码段规则（交易所惯例口径）：
 *   沪市 5 开头：51/56/58 ETF（50 系封闭基金/LOF 归 fund 预留，本批保守不判）；
 *   深市 15 开头 ETF；深市 16/18 开头（LOF/封闭基金）本批按 fund 预留不输出；
 * - board：主板 / 创业板(SZ 30) / 科创板(SH 68) / 北交所(BJ)；ETF 无板块概念。
 */

/** 场内 ETF：沪 51/56/58 开头，深 15 开头（与 backtest.isEtfCode 同口径，超集仅含 56/58 已一致） */
export function isEtfCodeRule(code: string): boolean {
  const c = code.toUpperCase();
  return /^SH(51|56|58)/.test(c) || /^SZ15/.test(c);
}

/** 品种类型（contract-v1 §4）。本批仅输出 stock | etf（fund/index 预留不识别）。 */
export type AssetType = "stock" | "etf";

/**
 * 代码 → assetType：
 * - 场内 ETF 代码段 → etf；
 * - 其余（含场外基金代码——本批无行情源，不识别不输出 fund）→ stock 口径不虚判，
 *   非沪深的 HK/US 代码同样按各自市场原样返回 stock（契约范围仅 A 股/场内基金）。
 */
export function assetTypeOf(code: string): AssetType {
  return isEtfCodeRule(code) ? "etf" : "stock";
}

/** 板块枚举（契约 §4 board） */
export type Board = "main" | "chinext" | "star" | "bse";

/**
 * 代码 → board：
 * SH 68 → star；SZ 30 → chinext；BJ 前缀 → bse；其余 → main。
 * ETF 无板块概念，统一 main（不参与板块黑名单，消费方按 assetType 区分）。
 */
export function boardOf(code: string): Board {
  const c = code.toUpperCase();
  const m = /^(SH|SZ|BJ)(\d{6})$/.exec(c);
  if (!m?.[1] || !m[2]) return "main";
  const market = m[1];
  const digits = m[2];
  if (market === "BJ") return "bse";
  if (market === "SH" && digits.startsWith("68")) return "star";
  if (market === "SZ" && digits.startsWith("30")) return "chinext";
  return "main";
}

/** K 线 count 契约上限：上游腾讯源单次实测硬上限 2001（count=2000 返回 2001 行，2001 起 param error），
 *  契约留余量定 1600（≥1600 目标达成，单次请求即可覆盖）。 */
export const KLINE_MAX_COUNT = 1600;
/** syncKlines 单次同步上限（同批从 800 提升，与契约上限一致） */
export const KLINE_SYNC_MAX_COUNT = 1600;
