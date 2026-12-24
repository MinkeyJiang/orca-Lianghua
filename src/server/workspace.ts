/**
 * S1-T11 · A11 GET /api/v2/workspace 聚合层（src/server/workspace.ts + index.ts 挂载）
 * ================================
 * 07 A11：一次请求聚合十模块——行情（quotes）、自选（watchlist）、涨幅榜（spotRank）、
 * 当日异动（anomaly）、K 线（klines）、批次摘要（batch：job 表最近批次+状态）、
 * 持仓估值摘要（exposures：A09）、跟踪分母摘要（tracking：A10）、健康状态（quality：T05）、
 * 观察入口（observation：T12）。
 *
 * 模块独立降级语义（07 A11 + C11 缺数据不画假线）：
 * - 每 module 独立 moduleState：ok / degraded / unavailable + lastSuccessAt（历史成功保留，
 *   不因一次失败清空——不虚造）+ degradedReason（前端显示原因，不显示空图表）；
 * - 每模块独立预算（缺省 WORKSPACE_MODULE_TIMEOUT_MS=4000）：超时 → unavailable +
 *   timedOut=true（504 语义标注）；一模块失败/超时不影响其他模块（独立 try/timeout 包裹）；
 * - 数据不虚造：unavailable/degraded 模块 data=null——前端不画空图表/假线；
 *   「空但正常」（如空自选、无异动）= degraded + 显式原因（区别于失败）。
 *
 * 红线：本层只读聚合（零业务表写入）；不改 quality/snapshot/observation 引擎语义；
 * 不接新数据源（全部复用既有模块函数；deps 注入面供 hermetic 测试替身）。
 */

import type Database from "better-sqlite3";
import { getDb } from "./db.js";
import { getQuotes } from "./quotes.js";
import { getStoredKlines } from "./klines.js";
import { listWatchlist } from "./watchlist.js";
import type { WatchItem } from "../shared/types.js";
import { listAnomalies } from "./anomaly.js";
import { trackingBatchQuery, type TrackingQueryResult } from "./signal-tracker.js";
import { domainHealth } from "./quality/healthEngine.js";
import type { DomainHealth } from "./quality/types.js";
import { listObservations, listReviewDue } from "./observation/store.js";
import { beijingToday } from "./signals.js";

/** 每模块独立预算（毫秒）：交互预算 4s 口径（07 共用规则；源级预算 budget_ms 由 gateway 承载） */
export const WORKSPACE_MODULE_TIMEOUT_MS = 4_000;

/** 模块清单（07 A11 modules；顺序=前端卡片顺序） */
export const WORKSPACE_MODULES = [
  "quotes",
  "watchlist",
  "spotRank",
  "anomaly",
  "klines",
  "batch",
  "exposures",
  "tracking",
  "quality",
  "observation",
] as const;

export type ModuleName = (typeof WORKSPACE_MODULES)[number];
export type ModuleStateEnum = "ok" | "degraded" | "unavailable";

/** moduleState 行（07 A11 契约面） */
export interface ModuleState {
  name: string;
  state: ModuleStateEnum;
  /** 该模块最近一次成功时刻（ISO；一次成功后失败保留历史值，不虚造不清空） */
  lastSuccessAt: string | null;
  /** degraded/unavailable 原因（缺数据不画假线：前端显示原因，不显示空图表） */
  degradedReason: string | null;
  /** 504 标超时：模块在预算内未返回（区别于数据不可用） */
  timedOut: boolean;
}

export interface WorkspaceResult {
  generatedAt: string;
  /** 模块数据（unavailable/degraded→payload 可为 null/空——不画假线） */
  modules: Record<string, unknown>;
  moduleState: ModuleState[];
}

/** 涨幅榜结果注入面（与 spot.SpotRankResult 同形，避免 import 循环） */
type SpotRankLike = { ok: true; degraded?: false; fetchedAt?: string; stocks: unknown[] } | { ok: false; degraded: true; reason: string };

/** 内部降级标记（payload 与标记分离；unavailable 直接 data=null） */
interface Flagged<T = unknown> {
  __degraded: boolean;
  __reason: string | null;
  payload: T;
}

function flag<T>(degraded: boolean, reason: string | null, payload: T): Flagged<T> {
  return { __degraded: degraded, __reason: reason, payload };
}

/**
 * 模块维度 lastSuccessAt 记账（07 A11 契约：进程级持久化口径，PM 复检批2 修复②）。
 * 成功时更新、失败/超时时保留历史值——跨请求不丢；进程重启后重置（S2 改进：持久化到库）。
 * resetLastSuccess() 供测试隔离（hermetic 用例互不污染）。
 */
const lastSuccessAtMap = new Map<string, string>();
export function resetLastSuccess(): void {
  lastSuccessAtMap.clear();
}

/** 聚合层注入面（hermetic 测试逐模块注入替身；缺省=生产实现） */
export interface WorkspaceDeps {
  db?: Database.Database;
  now?: () => string;
  timeoutMs?: number;
  quotesFn?: (codes: string[]) => Promise<{ quotes: unknown[]; failed: string[] }>;
  watchlistFn?: () => WatchItem[];
  spotRankFn?: (limitRaw?: unknown) => Promise<SpotRankLike>;
  anomalyFn?: () => { date: string; count: number; events: unknown[] };
  klinesFn?: (code: string, limit?: number) => unknown[];
  exposuresFn?: () => Promise<unknown>;
  trackingFn?: () => TrackingQueryResult;
  qualityFn?: (db: Database.Database) => DomainHealth | null;
  observationFn?: (db: Database.Database) => { active: number; reviewDue: number; archived: number };
  batchFn?: (db: Database.Database) => { lastRun: string | null; state: string; jobs: number; marketDate?: string | null } | null;
}

/** 批次摘要（job 表最近批次+状态；无行 → not_run 不虚造） */
export function batchSummary(db: Database.Database): {
  lastRun: string | null;
  state: string;
  jobs: number;
  marketDate: string | null;
} {
  const row = db
    .prepare(`SELECT market_date, state, created_at, ended_at FROM job ORDER BY id DESC LIMIT 1`)
    .get() as { market_date: string; state: string; created_at: string; ended_at: string | null } | undefined;
  if (!row) return { lastRun: null, state: "not_run", jobs: 0, marketDate: null };
  return { lastRun: row.ended_at ?? row.created_at, state: row.state, jobs: 1, marketDate: row.market_date };
}

/** 观察入口摘要（T12 入口语义：计数面；行明细走 /api/v2/observations） */
export function observationSummary(db: Database.Database): { active: number; reviewDue: number; archived: number } {
  const active = Number(
    (db.prepare(`SELECT COUNT(*) AS n FROM observation WHERE status = 'active'`).get() as { n: number }).n,
  );
  const archived = Number((db.prepare(`SELECT COUNT(*) AS n FROM observation WHERE status = 'archived'`).get() as { n: number }).n);
  const reviewDue = listReviewDue(db).length;
  return { active, reviewDue, archived };
}

/** quality 域状态投影（T05 域健康摘要；无登记源 → null 不虚造健康） */
function qualitySummary(h: DomainHealth): Record<string, unknown> {
  return {
    domain: h.domain,
    family: h.family,
    freshness: h.freshness,
    checks: h.checks,
    issuesCount: h.issues.length,
    singleSource: h.family.length === 1,
    note: "明细见 GET /api/v2/quality?domain=daily-kline",
  };
}

/** tracking 摘要投影（A10 分母口径原样透传；明细走 /api/v2/tracking） */
function trackingSummaryOf(t: TrackingQueryResult): Record<string, unknown> {
  return {
    eligibleN: t.eligibleN,
    filledN: t.filledN,
    t1WinRate: t.t1WinRate,
    t5WinRate: t.t5WinRate,
    t1Date: t.t1Date,
    t5Date: t.t5Date,
    denominatorBasis: t.denominatorBasis,
    note: "明细见 GET /api/v2/tracking",
  };
}

/** exposures 摘要投影（A09 明细的聚合面；明细走 /api/v2/exposures） */
function exposuresSummaryOf(data: unknown): Record<string, unknown> {
  const d = data as {
    byCurrency?: unknown[];
    coverage?: { quoted: number; expected: number };
    availableCash?: { status?: string };
    gaps?: unknown[];
    totalPnl?: number | null;
  };
  const cov = d.coverage ?? { quoted: 0, expected: 0 };
  const partial = cov.expected > 0 && cov.quoted < cov.expected;
  return {
    byCurrency: d.byCurrency ?? [],
    coverage: cov,
    availableCashStatus: d.availableCash?.status ?? "UNKNOWN",
    totalPnl: d.totalPnl ?? null,
    gapsCount: (d.gaps ?? []).length,
    note: partial ? `部分持仓缺报价（${cov.quoted}/${cov.quoted + (cov.expected - cov.quoted)}）；明细见 GET /api/v2/exposures` : "明细见 GET /api/v2/exposures",
  };
}

/** K 线模块装配：自选前 3 只的库内日K可得性（缺数据=degraded 显式，不画假线） */
function klinesModuleData(
  klinesFn: (code: string, limit?: number) => unknown[],
  watchlistFn: () => WatchItem[],
): Flagged {
  const codes = watchlistFn().slice(0, 3).map((w) => w.code);
  if (codes.length === 0) {
    return { __degraded: true, __reason: "无自选标的，K 线模块无数据（不画假线）", payload: { instruments: [] } };
  }
  const instruments = codes.map((code) => {
    const bars = klinesFn(code, 60) ?? [];
    return { code, count: bars.length, available: bars.length > 0 };
  });
  const anyData = instruments.some((i) => i.available);
  if (!anyData) {
    return {
      __degraded: true,
      __reason: "库内无日K（打开K线页同步后可见；不画假线）",
      payload: { instruments },
    };
  }
  return { __degraded: false, __reason: null, payload: { instruments } };
}

/** 单模块执行：独立 try/预算超时；失败/超时 → unavailable（成功后 lastSuccessAt 记账） */
async function runModule(
  name: ModuleName,
  fn: () => Promise<unknown>,
  opts: { timeoutMs: number; now: () => string },
): Promise<{ data: unknown; state: ModuleStateEnum; lastSuccessAt: string | null; reason: string | null; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const out = await Promise.race([
      fn(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error(`模块超时（>${opts.timeoutMs}ms）`), { name: "TimeoutError" }));
        }, opts.timeoutMs);
      }),
    ]);
    const at = opts.now();
    lastSuccessAtMap.set(name, at); // 进程级记账：成功即更新（07 A11 模块维度历史成功时刻）
    if (out !== null && typeof out === "object" && "__degraded" in (out as Record<string, unknown>)) {
      const f = out as Flagged;
      return { data: f.payload, state: f.__degraded ? "degraded" : "ok", lastSuccessAt: at, timedOut: false, reason: f.__reason };
    }
    return { data: out, state: "ok", lastSuccessAt: at, timedOut: false, reason: null };
  } catch (err) {
    const timedOut = (err as Error).name === "TimeoutError";
    return {
      data: null,
      state: "unavailable",
      lastSuccessAt: lastSuccessAtMap.get(name) ?? null, // 失败/超时保留历史成功时刻（不回退 null）
      reason: timedOut ? `模块超时（>${opts.timeoutMs}ms，504 语义）` : ((err as Error).message ?? "模块异常"),
      timedOut,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * A11 聚合主入口（index.ts 挂载 GET /api/v2/workspace）。
 * 十模块各自独立执行（每模块独立预算；一模块失败/超时只影响自身 moduleState）。
 */
export async function buildWorkspace(deps: WorkspaceDeps = {}): Promise<WorkspaceResult> {
  const db = deps.db ?? getDb();
  const now = deps.now ?? (() => new Date().toISOString());
  const timeoutMs = deps.timeoutMs ?? WORKSPACE_MODULE_TIMEOUT_MS;
  const generatedAt = now();

  const watchlistFn = deps.watchlistFn ?? (() => listWatchlist());
  const quotesFn = deps.quotesFn ?? (async (codes: string[]) => (await getQuotes(codes)) as never);
  const spotRankFn = deps.spotRankFn ?? (async () => {
    const { getSpotRank } = await import("./spot.js");
    return (await getSpotRank(10)) as unknown as SpotRankLike;
  });
  const anomalyFn = deps.anomalyFn ?? (() => listAnomalies(beijingToday()) as unknown as { date: string; count: number; events: unknown[] });
  const klinesFn = deps.klinesFn ?? ((code: string, limit?: number) => getStoredKlines(code, limit ?? 60) as unknown[]);
  const exposuresFn = deps.exposuresFn ?? (async () => {
    const { buildExposures } = await import("./exposures.js");
    return buildExposures() as unknown;
  });
  const trackingFn = deps.trackingFn ?? (() => trackingBatchQuery({ limit: 1 }));
  const qualityFn = deps.qualityFn ?? ((d: Database.Database) => domainHealth(d, "daily-kline"));
  const observationFn = deps.observationFn ?? ((d: Database.Database) => observationSummary(d));
  const batchFn = deps.batchFn ?? ((d: Database.Database) => batchSummary(d));

  const moduleState: ModuleState[] = [];
  const modules: Record<string, unknown> = {};

  const collect = async (
    name: ModuleName,
    fn: () => Promise<unknown>,
  ): Promise<void> => {
    const r = await runModule(name, fn, { timeoutMs, now });
    moduleState.push({
      name,
      state: r.state,
      lastSuccessAt: r.lastSuccessAt,
      degradedReason: r.reason,
      timedOut: r.timedOut,
    });
    modules[name] = r.data;
  };

  // ---- 行情：自选标的批量报价（空自选=degraded 显式说明，不是行情失败）----
  await collect("quotes", async () => {
    const codes = watchlistFn().map((w) => w.code);
    if (codes.length === 0) {
      return flag(true, "空自选：无行情可取（空自选不是行情失败）", { quotes: [], failed: [], note: "空自选" });
    }
    const r = (await quotesFn(codes)) as { quotes: unknown[]; failed: string[] };
    if (r.quotes.length === 0 && (r.failed?.length ?? 0) > 0) {
      throw new Error("行情全部失败（quote 源不可用）");
    }
    if (r.quotes.length === 0) {
      return flag(true, "行情返回空（自选标的暂无报价）", r);
    }
    return flag(false, null, r);
  });

  // ---- 自选 ----
  await collect("watchlist", async () => {
    const items = watchlistFn();
    return flag(items.length === 0, items.length === 0 ? "自选为空（可添加自选标的）" : null, { items });
  });

  // ---- 涨幅榜（侧车 spot；ok:false → unavailable）----
  await collect("spotRank", async () => {
    const r = await spotRankFn();
    if (!r.ok) throw new Error(r.reason ?? "涨幅榜不可用");
    return flag(r.stocks.length === 0, r.stocks.length === 0 ? "涨幅榜为空" : null, r.stocks);
  });

  // ---- 当日异动 ----
  await collect("anomaly", async () => {
    const a = anomalyFn();
    return flag(a.count === 0, a.count === 0 ? "当日无异动事件（空事件流不是失败）" : null, a);
  });

  // ---- K 线（自选前 3 只库内日K可得性；缺数据不画假线）----
  await collect("klines", async () => klinesModuleData(klinesFn, watchlistFn));

  // ---- 批次摘要（job 最近批次；无批次 → degraded not_run）----
  await collect("batch", async () => {
    const b = batchFn(db);
    if (b == null || b.state === "not_run") {
      return flag(true, "尚无扫描批次（job 表无行）", b);
    }
    return flag(false, null, b);
  });

  // ---- 持仓估值摘要（A09 投影；无持仓 → degraded 空仓）----
  await collect("exposures", async () => {
    const data = await exposuresFn();
    const cov = (data as { coverage?: { quoted: number; expected: number } }).coverage ?? { quoted: 0, expected: 0 };
    const empty = cov.expected === 0;
    return flag(empty, empty ? "无持仓（估值摘要为空不是失败）" : null, exposuresSummaryOf(data));
  });

  // ---- 跟踪分母摘要（A10 投影；无在册行 → degraded）----
  await collect("tracking", async () => {
    const t = trackingFn();
    const empty = t.eligibleN === 0;
    return flag(empty, empty ? "暂无在册跟踪行（未产生批次买入信号）" : null, trackingSummaryOf(t));
  });

  // ---- 健康状态（T05 daily-kline 域健康；无登记源 → degraded unknown 不虚造健康）----
  await collect("quality", async () => {
    const h = qualityFn(db);
    if (h == null) {
      return flag(true, "daily-kline 域无登记源（未注册健康检查）", null);
    }
    return flag(h.checks.some((c) => c.result !== "pass"), h.checks.some((c) => c.result !== "pass") ? `健康检查未全过（freshness=${h.freshness}）` : null, qualitySummary(h));
  });

  // ---- 观察入口（T12；零观察 → degraded 空态）----
  await collect("observation", async () => {
    const o = observationFn(db);
    return flag(o.active === 0 && o.archived === 0, o.active === 0 && o.archived === 0 ? "暂无观察条件（可在自选/观察面板添加）" : null, o);
  });

  return { generatedAt, modules, moduleState };
}
