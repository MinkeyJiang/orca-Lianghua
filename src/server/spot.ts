/**
 * N3 实时涨幅排行（批2e）
 * ================================
 * 数据来源：侧车 GET /spot（全市场实时快照，侧车侧已有 15s 缓存 + 单飞）。
 * Node 侧再做 30s 进程缓存控频：多个页面/多次轮询共享同一份快照，
 * 防止把侧车（进而把东财）打穿。
 *
 * 降级语义：侧车不可用/降级时返回 { ok:false, degraded:true, reason }，
 * 绝不虚构数据；涨幅榜按 pct_chg 降序取 TopN（limit 1~100，默认 20）。
 */

import { fetchSpot, type SpotQuote } from "./akshare.js";
import { ingestSpotSnapshot } from "./anomaly.js";
import { sharedGateway } from "./gateway/sourceGateway.js";

/**
 * T05-C 接线：spot 域健康网关观测点（source-gated gateway）。
 * - spot 取数本体已在 akshare.ts 经网关（akshare-sidecar/meta，retries:0 首试即降）；
 * - 此处补熔断/恢复联动：取数成功 → recordQualityPass；降级 → recordQualityFail
 *   （B 恢复语义：熔断期新批次不喂异动流——降级路径本就不喂，双重保险）；
 * - 网关不可用（未开库单测）→ 静默跳过联动（行为兼容）。
 */
function spotQualityFeedback(ok: boolean): void {
  try {
    const gw = sharedGateway();
    if (ok) gw.recordQualityPass("akshare-sidecar:meta");
    else gw.recordQualityFail("akshare-sidecar:meta");
  } catch {
    // 网关不可用：联动跳过，不影响榜单主链路
  }
}

/** Node 侧快照缓存 TTL（毫秒）：页面 30s 轮询，多个页面共享一次侧车请求 */
const SPOT_TTL_MS = 30_000;

/** limit 参数边界 */
export const SPOT_RANK_LIMIT_MIN = 1;
export const SPOT_RANK_LIMIT_MAX = 100;
export const SPOT_RANK_LIMIT_DEFAULT = 20;

interface SpotCacheEntry {
  at: number;
  result: SpotSnapshot;
}

/** 对外快照结构（ok:true 时） */
export interface SpotSnapshot {
  fetchedAt: string;
  count: number;
  stocks: SpotQuote[];
}

export type SpotRankResult =
  | { ok: true; degraded: false; fetchedAt: string; stocks: SpotQuote[] }
  | { ok: false; degraded: true; reason: string };

let cache: SpotCacheEntry | null = null;

/** 测试钩子：清空进程缓存（不导出给路由） */
export function _resetSpotCache(): void {
  cache = null;
}

/** 取快照（带 30s 进程缓存）；降级结果不缓存，下次请求会重试侧车 */
export async function getSpotSnapshot(): Promise<SpotSnapshot | { ok: false; degraded: true; reason: string }> {
  const now = Date.now();
  if (cache && now - cache.at < SPOT_TTL_MS) {
    return cache.result;
  }
  const r = await fetchSpot();
  if (!r.ok) {
    // 降级不缓存：侧车恢复后下一次请求立即可用；T05-C：熔断/恢复联动（quality fail）
    spotQualityFeedback(false);
    return { ok: false, degraded: true, reason: r.reason };
  }
  const snap: SpotSnapshot = {
    fetchedAt: r.fetchedAt,
    count: r.stocks.length,
    stocks: r.stocks,
  };
  if (snap.stocks.length === 0) {
    // 批3b N2：全市场快照不可能合理地为空 —— ok:true 空快照视为无效数据，
    // 不写入缓存（避免后续 TTL 内把「空」当有效数据），降级提示正常显出。
    // 批3d回归小修：空快照=无效数据，同样不得喂入异动流（否则制造虚假基线）。
    return { ok: false, degraded: true, reason: "侧车返回空快照（疑似数据异常），未缓存" };
  }
  // 批3d跨批真缺陷修复：生产接线 —— 成功快照（缓存写入前）喂入异动监测流。
  // 降级/空快照路径不喂入；ingest 异常吞掉+日志，绝不影响榜单/看板主链路。
  try {
    ingestSpotSnapshot({ ts: r.fetchedAt, stocks: r.stocks });
  } catch (err) {
    console.error(`[spot] 异动流喂入失败（不影响涨幅榜主链路）：${(err as Error).message ?? err}`);
  }
  // T05-C：成功快照 → 网关恢复链路记 quality pass（probing 状态下两轮连续通过 → active）
  spotQualityFeedback(true);
  cache = { at: now, result: snap };
  return snap;
}

/** 解析 limit 查询参数：空/非法回退默认，越界裁剪到 1~100 */
export function parseSpotLimit(raw: unknown): number {
  if (raw == null || raw === "") return SPOT_RANK_LIMIT_DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return SPOT_RANK_LIMIT_DEFAULT;
  return Math.min(Math.max(Math.trunc(n), SPOT_RANK_LIMIT_MIN), SPOT_RANK_LIMIT_MAX);
}

/**
 * 涨幅榜 TopN：按 pct_chg 降序（同涨幅按代码升序稳定排序）。
 * pct_chg 缺失的行不参与排名（不虚构 0 值）。
 */
export function rankByPct(stocks: SpotQuote[], limit: number): SpotQuote[] {
  return stocks
    .filter((s) => s.pct_chg != null)
    .sort((a, b) => (b.pct_chg as number) - (a.pct_chg as number) || a.code.localeCompare(b.code))
    .slice(0, limit);
}

/** GET /api/spot/rank?limit=20 的 handler 逻辑（独立成函数便于单测） */
export async function getSpotRank(limitRaw: unknown): Promise<SpotRankResult> {
  const snap = await getSpotSnapshot();
  if (!("stocks" in snap)) {
    return snap;
  }
  const limit = parseSpotLimit(limitRaw);
  return { ok: true, degraded: false, fetchedAt: snap.fetchedAt, stocks: rankByPct(snap.stocks, limit) };
}
