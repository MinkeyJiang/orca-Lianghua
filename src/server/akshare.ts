/**
 * AKShare 侧车客户端骨架（批1a）
 * ================================
 * 侧车服务（本地 Python AKShare HTTP 包装）本批不建，仅约定客户端协议：
 * - 基址默认 http://127.0.0.1:3460，可用环境变量 AKSHARE_BASE_URL 覆盖；
 * - 请求带明确超时（默认 4s，AbortSignal.timeout；spot 专用 2s，批3a收紧）；
 * - 任何失败（网络错误、超时、非 2xx、响应结构不符）都不抛到主流程，
 *   统一返回降级结构 { ok: false, degraded: true, reason }；
 * - 因子数据本批走 fixture 注入路径：设置 AKSHARE_FIXTURE_FILE 指向 JSON 文件时
 *   直接读文件返回（不发起网络请求），便于离线测试与开发；
 * - 另提供可注入的 fetchFactor 依赖（createAkshareClient({ fetchFactor })），
 *   供单测替身使用。
 *
 * TODO(批1b): 实现侧车服务（Python AKShare HTTP 包装）与真实因子拉取、
 *             adj_factor/qfq_price 入库同步逻辑。
 */

// 服务端模块，顶层 import（复验③：ESM 下不能用 require，会在运行时报
// "require is not defined" 并被降级吞掉，fixture 永远不可用）
import fs from "node:fs";
import {
  sharedGateway,
  resetSharedGatewayForTest,
  type GatewayFetchInput,
  type GatewayExec,
} from "./gateway/sourceGateway.js";

/** 单只股票某日的复权因子记录（侧车 /factors 协议） */
export interface FactorRecord {
  /** 规范化代码，如 SH600519 */
  code: string;
  /** 交易日 YYYY-MM-DD */
  date: string;
  /** 后复权因子（上市首日归一为 1）；qfqPrice 可选 */
  adjFactor: number;
  qfqPrice?: number | null;
}

export type FactorResult =
  | { ok: true; degraded: false; records: FactorRecord[] }
  | { ok: false; degraded: true; reason: string };

export type FetchFactor = (
  code: string,
  options?: { start?: string; end?: string },
) => Promise<FactorResult>;

const DEFAULT_BASE_URL = "http://127.0.0.1:3460";
const DEFAULT_TIMEOUT_MS = 4000;
/**
 * spot（全市场快照）专用超时（board-fe-2 后置修复，方案2，老板拍板）：
 * 东财 clist 反爬后侧车自动切腾讯备用链逐批拉取，全市场首拉实测 11-20s
 * （冷启或缓存过期后）；2s 预算必超时 → 网关三连败 → 熕断 60s 死循环。
 * 放宽到 25s 与网关登记预算（source_registry budget_ms=25000）及侧车
 * AK_TIMEOUT=25s 对齐（E09 口径：Node 等待上限 ≥ 侧车处理时间）；
 * 热缓存时侧车响应 <1s，页面仍即时返回。503+reason 降级行为不变。
 */
export const SPOT_TIMEOUT_MS = 25_000;

export function akshareBaseUrl(): string {
  const raw = process.env.AKSHARE_BASE_URL?.trim();
  return raw && raw.length > 0 ? raw : DEFAULT_BASE_URL;
}

/** 读取 fixture 文件（AKSHARE_FIXTURE_FILE），解析为 FactorRecord[]；失败返回降级标记 */
function loadFixture(): FactorResult {
  const file = process.env.AKSHARE_FIXTURE_FILE?.trim();
  if (!file) return { ok: false, degraded: true, reason: "未设置 AKSHARE_FIXTURE_FILE" };
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return { ok: false, degraded: true, reason: `fixture 结构不符（应为数组）：${file}` };
    }
    const records: FactorRecord[] = [];
    for (const item of parsed) {
      const rec = item as Partial<FactorRecord>;
      if (
        typeof rec?.code === "string" &&
        typeof rec?.date === "string" &&
        typeof rec?.adjFactor === "number" &&
        Number.isFinite(rec.adjFactor) &&
        rec.adjFactor > 0
      ) {
        records.push({ code: rec.code, date: rec.date, adjFactor: rec.adjFactor, qfqPrice: rec.qfqPrice ?? null });
      }
    }
    return { ok: true, degraded: false, records };
  } catch (err) {
    return { ok: false, degraded: true, reason: `fixture 读取失败：${(err as Error).message ?? err}` };
  }
}

/** 把侧车返回的 {date, adj_factor} 行容错规整为 FactorRecord（不合法行丢弃）
 * 侧车行无 code（code 在信封顶层 data.code），由调用方补齐 */
export function normalizeFactorItems(items: unknown, code: string): FactorRecord[] {
  if (!Array.isArray(items)) return [];
  const out: FactorRecord[] = [];
  for (const item of items) {
    const rec = item as Partial<{ date: unknown; adj_factor: unknown; qfq_price: unknown }>;
    if (typeof rec?.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(rec.date)) continue;
    const adj = Number(rec?.adj_factor);
    if (!Number.isFinite(adj) || adj <= 0) continue;
    const qfqRaw = (rec as { qfq_price?: unknown }).qfq_price;
    const qfq = qfqRaw == null ? null : Number(qfqRaw);
    out.push({
      code,
      date: rec.date,
      adjFactor: adj,
      qfqPrice: qfq != null && Number.isFinite(qfq) && qfq > 0 ? qfq : null,
    });
  }
  return out;
}

/**
 * T05-C 接线：把侧车 HTTP 取数包进 source-gated gateway（资格门禁→预算→重试→熔断缓存降级）。
 * - 资格门禁读 source_registry（akshare-sidecar/calendar / akshare-sidecar/meta / tencent-tx/factor）；
 * - 预算=登记值（侧车域 25000；E09 对齐后 Node 等待上限 ≥ 侧车 AK_TIMEOUT=25s 不互相截断）；
 * - 网关=唯一重试负责人（客户端不再自带重试循环）；熔断期走缓存标注降级不打源。
 * - 对外语封不变：门禁/熔断/超预算的降级 reason 原样透传给 {ok:false,degraded:true,reason}。
 *   无 DB 时（未 openDb 的单测路径）网关不可用 → 回退直连（降级语义不变，行为兼容）。
 */
function gwExec(url: URL, timeoutMs: number, accept = "application/json"): { exec: GatewayExec } {
  return {
    exec: async () => {
      const res = await fetch(url, {
        method: "GET",
        headers: { Accept: accept },
        signal: AbortSignal.timeout(timeoutMs),
      });
      return {
        status: res.status,
        ok: res.ok,
        json: () => res.json(),
        text: () => res.text(),
      };
    },
  };
}

/** 网关可用则走网关取数，否则回退直连（网关不可用不阻塞旧路径） */
function gwAvailable(): boolean {
  try {
    sharedGateway();
    return true;
  } catch {
    return false;
  }
}

/** 经网关取数并回填侧车信封降级 reason（门禁/熔断/超预算 reason 原样透传） */
async function gwFetchEnvelope(
  provider: string,
  domain: string,
  url: URL,
  timeoutMs: number,
): Promise<{ ok: true; data: unknown } | { ok: false; degraded: true; reason: string; status: number | null }> {
  const { exec } = gwExec(url, timeoutMs);
  const r = await sharedGateway().fetch({ provider, domain, exec, retries: 0 });
  if (r.ok) return { ok: true, data: r.data };
  const reason = r.reason ?? `取数失败（${provider}/${domain}）`;
  return { ok: false, degraded: true, reason, status: r.httpStatus ?? null };
}

/** 默认网络实现：GET {base}/api/factors?code=...&start=...&end=...，超时 4s，失败降级不抛出
 * 解析侧车信封 {ok:true,data:{count,factors:[{date,adj_factor}]},schema_version,fetched_at}；
 * 兼容旧顶层 records 数组结构（fixture 同构直排）。
 * T05-C 接线：HTTP 路径经网关（tencent-tx/factor 登记，预算 25000；网关重试，客户端不重试）。 */
export const httpFetchFactor: FetchFactor = async (code, options = {}) => {
  try {
    const url = new URL("/api/factors", akshareBaseUrl());
    url.searchParams.set("code", code);
    if (options.start) url.searchParams.set("start", options.start);
    if (options.end) url.searchParams.set("end", options.end);
    // T05-C：网关可用（DB 已开 + 登记行在）→ 经网关（资格门禁先于任何网络调用）；
    // 网关不可用（早期单测未开库）→ 直连原路径（行为兼容，不破旧测试）。
    if (gwAvailable()) {
      const g = await gwFetchEnvelope("tencent-tx", "factor", url, DEFAULT_TIMEOUT_MS);
      if (!g.ok) {
        // 上游 reason 原样透传（503+reason 契约）；网关层失败（门禁/熔断/预算）时无上游体，用网关 reason
        return { ok: false, degraded: true, reason: g.reason };
      }
      const body = g.data as Record<string, unknown>;
      if (body && typeof body === "object" && (body as { ok?: unknown }).ok === true) {
        const data = (body as { data?: { factors?: unknown; code?: unknown } }).data;
        if (!Array.isArray(data?.factors)) {
          return { ok: false, degraded: true, reason: "侧车响应结构不符（缺 factors 数组）" };
        }
        const envelopeCode = typeof (data as { code?: unknown }).code === "string"
          ? (data as { code: string }).code
          : code;
        const records = normalizeFactorItems(data?.factors, envelopeCode);
        return { ok: true, degraded: false, records };
      }
      if (body && typeof body === "object" && Array.isArray((body as { records?: unknown }).records)) {
        const records = (body as { records: FactorRecord[] }).records;
        return { ok: true, degraded: false, records };
      }
      return { ok: false, degraded: true, reason: "侧车响应结构不符（缺 factors/records 数组）" };
    }
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { ok: false, degraded: true, reason: `侧车响应 ${res.status}` };
    }
    const body: unknown = await res.json();
    if (body && typeof body === "object" && (body as { ok?: unknown }).ok === true) {
      const data = (body as { data?: { factors?: unknown; code?: unknown } }).data;
      // factors 必须是数组（空数组=合法无因子）；缺失/非数组 → 结构不符降级，不虚构空成功
      if (!Array.isArray(data?.factors)) {
        return { ok: false, degraded: true, reason: "侧车响应结构不符（缺 factors 数组）" };
      }
      const envelopeCode = typeof (data as { code?: unknown }).code === "string"
        ? (data as { code: string }).code
        : code;
      const records = normalizeFactorItems(data?.factors, envelopeCode);
      return { ok: true, degraded: false, records };
    }
    if (body && typeof body === "object" && Array.isArray((body as { records?: unknown }).records)) {
      const records = (body as { records: FactorRecord[] }).records;
      return { ok: true, degraded: false, records };
    }
    return { ok: false, degraded: true, reason: "侧车响应结构不符（缺 factors/records 数组）" };
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    return { ok: false, degraded: true, reason: `侧车不可达：${msg}` };
  }
};

export interface AkshareClient {
  /** 拉取复权因子（优先 fixture 注入，其次 HTTP 侧车）；永不抛出，失败返回降级标记 */
  fetchFactor: FetchFactor;
  /** 是否处于降级状态（最近一次 fetchFactor 失败） */
  lastDegraded: () => boolean;
}

/**
 * 构造 AKShare 客户端。依赖注入点：
 * - deps.fetchFactor：单测注入替身（不发起网络请求）；
 * - AKSHARE_FIXTURE_FILE：fixture 注入（文件路径），优先级高于 HTTP。
 */
export function createAkshareClient(deps: { fetchFactor?: FetchFactor } = {}): AkshareClient {
  let lastDegraded = false;
  const fetchFactor: FetchFactor = async (code, options = {}) => {
    // 1) 测试注入优先
    if (deps.fetchFactor) {
      try {
        const r = await deps.fetchFactor(code, options);
        lastDegraded = !r.ok;
        return r;
      } catch (err) {
        lastDegraded = true;
        return { ok: false, degraded: true, reason: `注入的 fetchFactor 异常：${(err as Error).message ?? err}` };
      }
    }
    // 2) fixture 注入（AKSHARE_FIXTURE_FILE）：按 code 过滤
    if (process.env.AKSHARE_FIXTURE_FILE?.trim()) {
      const r = loadFixture();
      lastDegraded = !r.ok;
      if (!r.ok) return r;
      const filtered = r.records.filter((x) => x.code === code);
      return { ok: true, degraded: false, records: filtered };
    }
    // 3) HTTP 侧车
    const r = await httpFetchFactor(code, options);
    lastDegraded = !r.ok;
    return r;
  };
  return { fetchFactor, lastDegraded: () => lastDegraded };
}

/** T05-C 测试钩子：重置共享网关（隔离熔断状态）；重导出网关模块钩子 */
export { resetSharedGatewayForTest };

/** 进程级单例（后续 sync 逻辑直接 import 使用） */
export const akshare = createAkshareClient();

// ---------------------------------------------------------------------------
// stock-meta（批2c）：侧车 GET /stock-meta 客户端（对齐既有客户端风格）
// ---------------------------------------------------------------------------

/** 侧车 /stock-meta 返回的单行元数据 */
export interface StockMetaRecord {
  code: string;
  name: string | null;
  list_date: string | null;
  is_st: number;
}

export type StockMetaResult =
  | { ok: true; degraded: false; metas: StockMetaRecord[] }
  | { ok: false; degraded: true; reason: string };

export type FetchStockMeta = () => Promise<StockMetaResult>;

/** 把侧车返回的 {code,name,list_date,is_st} 行容错规整为 StockMetaRecord（不合法行丢弃） */
export function normalizeStockMetaItems(items: unknown): StockMetaRecord[] {
  if (!Array.isArray(items)) return [];
  const out: StockMetaRecord[] = [];
  for (const item of items) {
    const rec = item as Partial<StockMetaRecord>;
    if (typeof rec?.code !== "string" || !rec.code) continue;
    out.push({
      code: rec.code,
      name: typeof rec.name === "string" && rec.name ? rec.name : null,
      list_date: typeof rec.list_date === "string" && rec.list_date ? rec.list_date : null,
      is_st: Number(rec.is_st) === 1 ? 1 : 0,
    });
  }
  return out;
}

/** 默认网络实现：GET {base}/stock-meta，超时 4s，失败降级不抛出
 * T05-C 接线：HTTP 路径经网关（akshare-sidecar/meta 登记，预算 25000）。 */
export const httpFetchStockMeta: FetchStockMeta = async () => {
  try {
    const url = new URL("/stock-meta", akshareBaseUrl());
    if (gwAvailable()) {
      const g = await gwFetchEnvelope("akshare-sidecar", "meta", url, DEFAULT_TIMEOUT_MS);
      if (!g.ok) {
        // 上游 reason 原样透传（503+reason 契约）；网关层失败（门禁/熔断/预算）时无上游体，用网关 reason
        return { ok: false, degraded: true, reason: g.reason };
      }
      const body = g.data as Record<string, unknown>;
      if (body && typeof body === "object" && (body as { ok?: unknown }).ok === true) {
        const data = (body as { data?: { stocks?: unknown } }).data;
        const metas = normalizeStockMetaItems(data?.stocks);
        return { ok: true, degraded: false, metas };
      }
      const reason =
        body && typeof body === "object" && typeof (body as { reason?: unknown }).reason === "string"
          ? ((body as { reason: string }).reason)
          : "侧车响应结构不符（ok!=true）";
      return { ok: false, degraded: true, reason };
    }
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { ok: false, degraded: true, reason: `侧车响应 ${res.status}` };
    }
    const body: unknown = await res.json();
    if (body && typeof body === "object" && (body as { ok?: unknown }).ok === true) {
      const data = (body as { data?: { stocks?: unknown } }).data;
      const metas = normalizeStockMetaItems(data?.stocks);
      return { ok: true, degraded: false, metas };
    }
    const reason =
      body && typeof body === "object" && typeof (body as { reason?: unknown }).reason === "string"
        ? ((body as { reason: string }).reason)
        : "侧车响应结构不符（ok!=true）";
    return { ok: false, degraded: true, reason };
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    return { ok: false, degraded: true, reason: `侧车不可达：${msg}` };
  }
};

/**
 * 拉取全市场 stock_meta（默认实现：HTTP 侧车；永不抛出，失败降级返回 null 语义即 ok:false）。
 * 测试用 createAkshareMetaClient({ fetchStockMeta }) 注入替身。
 */
export function createAkshareMetaClient(deps: { fetchStockMeta?: FetchStockMeta } = {}) {
  const fetchStockMetaFn: FetchStockMeta = deps.fetchStockMeta ?? httpFetchStockMeta;
  let lastDegraded = false;
  const fetchStockMeta: FetchStockMeta = async () => {
    try {
      const r = await fetchStockMetaFn();
      lastDegraded = !r.ok;
      return r;
    } catch (err) {
      lastDegraded = true;
      return { ok: false, degraded: true, reason: `fetchStockMeta 异常：${(err as Error).message ?? err}` };
    }
  };
  return { fetchStockMeta, lastDegraded: () => lastDegraded };
}

/** 进程级单例（scan.ts 预取 stock_meta 用；默认走 HTTP 侧车） */
export const akshareMeta = createAkshareMetaClient();
export const fetchStockMeta: FetchStockMeta = akshareMeta.fetchStockMeta;

// ---------------------------------------------------------------------------
// trade-dates（批2c 收尾）：侧车 GET /trade-dates 客户端（对齐既有客户端风格）
// ---------------------------------------------------------------------------

/**
 * 侧车 /trade-dates 返回的交易日历（ak.tool_trade_date_hist_sina）：
 * 全量交易日（含历史与未来）升序，YYYY-MM-DD。
 */
export type TradeDatesResult =
  | { ok: true; degraded: false; tradeDates: string[] }
  | { ok: false; degraded: true; reason: string };

export type FetchTradeDates = () => Promise<TradeDatesResult>;

/** 交易日字符串口径：YYYY-MM-DD */
const TRADE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 把侧车返回的 trade_dates 容错规整为字符串数组（仅保留 YYYY-MM-DD，去重升序；非法行丢弃） */
export function normalizeTradeDates(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  const set = new Set<string>();
  for (const item of items) {
    if (typeof item === "string" && TRADE_DATE_RE.test(item)) set.add(item);
  }
  return [...set].sort();
}

/** 默认网络实现：GET {base}/trade-dates，超时 4s，失败降级不抛出
 * T05-C 接线：HTTP 路径经网关（akshare-sidecar/calendar 登记，预算 25000）。 */
export const httpFetchTradeDates: FetchTradeDates = async () => {
  try {
    const url = new URL("/trade-dates", akshareBaseUrl());
    if (gwAvailable()) {
      const g = await gwFetchEnvelope("akshare-sidecar", "calendar", url, DEFAULT_TIMEOUT_MS);
      if (!g.ok) {
        // 上游 reason 原样透传（503+reason 契约）；网关层失败（门禁/熔断/预算）时无上游体，用网关 reason
        return { ok: false, degraded: true, reason: g.reason };
      }
      const body = g.data as Record<string, unknown>;
      if (body && typeof body === "object" && (body as { ok?: unknown }).ok === true) {
        const data = (body as { data?: { trade_dates?: unknown } }).data;
        const tradeDates = normalizeTradeDates(data?.trade_dates);
        return { ok: true, degraded: false, tradeDates };
      }
      const reason =
        body && typeof body === "object" && typeof (body as { reason?: unknown }).reason === "string"
          ? ((body as { reason: string }).reason)
          : "侧车响应结构不符（ok!=true）";
      return { ok: false, degraded: true, reason };
    }
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { ok: false, degraded: true, reason: `侧车响应 ${res.status}` };
    }
    const body: unknown = await res.json();
    if (body && typeof body === "object" && (body as { ok?: unknown }).ok === true) {
      const data = (body as { data?: { trade_dates?: unknown } }).data;
      const tradeDates = normalizeTradeDates(data?.trade_dates);
      return { ok: true, degraded: false, tradeDates };
    }
    const reason =
      body && typeof body === "object" && typeof (body as { reason?: unknown }).reason === "string"
        ? ((body as { reason: string }).reason)
        : "侧车响应结构不符（ok!=true）";
    return { ok: false, degraded: true, reason };
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    return { ok: false, degraded: true, reason: `侧车不可达：${msg}` };
  }
};

/**
 * 拉取交易日历（默认实现：HTTP 侧车；永不抛出，失败降级返回 ok:false）。
 * 测试用 createAkshareCalendarClient({ fetchTradeDates }) 注入替身。
 */
export function createAkshareCalendarClient(deps: { fetchTradeDates?: FetchTradeDates } = {}) {
  const fetchTradeDatesFn: FetchTradeDates = deps.fetchTradeDates ?? httpFetchTradeDates;
  let lastDegraded = false;
  const fetchTradeDates: FetchTradeDates = async () => {
    try {
      const r = await fetchTradeDatesFn();
      lastDegraded = !r.ok;
      return r;
    } catch (err) {
      lastDegraded = true;
      return { ok: false, degraded: true, reason: `fetchTradeDates 异常：${(err as Error).message ?? err}` };
    }
  };
  return { fetchTradeDates, lastDegraded: () => lastDegraded };
}

/** 进程级单例（scan.ts 交易日判定用；默认走 HTTP 侧车） */
export const akshareCalendar = createAkshareCalendarClient();
export const fetchTradeDates: FetchTradeDates = akshareCalendar.fetchTradeDates;

// ---------------------------------------------------------------------------
// spot（批2e N3）：侧车 GET /spot 客户端（对齐既有客户端风格）
// ---------------------------------------------------------------------------

/** 侧车 /spot 返回的单行全市场快照 */
export interface SpotQuote {
  code: string;
  name: string | null;
  price: number | null;
  pct_chg: number | null;
  volume: number | null;
  amount: number | null;
}

export type SpotResult =
  | { ok: true; degraded: false; fetchedAt: string; stocks: SpotQuote[] }
  | { ok: false; degraded: true; reason: string };

export type FetchSpot = () => Promise<SpotResult>;

/** 数值规整：undefined/null/非法字符串/NaN → null（不虚构 0）；null 语义保留为 null */
function toNum(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 把侧车返回的 spot 行容错规整为 SpotQuote（不合法行丢弃） */
export function normalizeSpotItems(items: unknown): SpotQuote[] {
  if (!Array.isArray(items)) return [];
  const out: SpotQuote[] = [];
  for (const item of items) {
    const rec = item as Partial<SpotQuote>;
    if (typeof rec?.code !== "string" || !rec.code) continue;
    out.push({
      code: rec.code,
      name: typeof rec.name === "string" && rec.name ? rec.name : null,
      price: toNum(rec.price),
      pct_chg: toNum(rec.pct_chg),
      volume: toNum(rec.volume),
      amount: toNum(rec.amount),
    });
  }
  return out;
}

/** 默认网络实现：GET {base}/spot，超时 2s（批3a收紧），失败降级不抛出
 * T05-C 接线：HTTP 路径经网关（akshare-sidecar/meta 域承载快照——侧车快照域登记为
 * akshare-sidecar（代理族）；retries:0 保留交互面首试即降契约，预算走登记值 25000）。 */
export const httpFetchSpot: FetchSpot = async () => {
  try {
    const url = new URL("/spot", akshareBaseUrl());
    if (gwAvailable()) {
      const g = await gwFetchEnvelope("akshare-sidecar", "meta", url, SPOT_TIMEOUT_MS);
      if (!g.ok) {
        // 上游 reason 原样透传（503+reason 契约）；网关层失败时用网关 reason
        return { ok: false, degraded: true, reason: g.reason };
      }
      const body = g.data as Record<string, unknown>;
      if (body && typeof body === "object" && (body as { ok?: unknown }).ok === true) {
        const data = (body as { data?: { stocks?: unknown; fetched_at?: unknown } }).data;
        const stocks = normalizeSpotItems(data?.stocks);
        const fetchedAt =
          typeof (body as { fetched_at?: unknown }).fetched_at === "string"
            ? ((body as { fetched_at: string }).fetched_at)
            : "";
        return { ok: true, degraded: false, fetchedAt, stocks };
      }
      const reason =
        body && typeof body === "object" && typeof (body as { reason?: unknown }).reason === "string"
          ? ((body as { reason: string }).reason)
          : "侧车响应结构不符（ok!=true）";
      return { ok: false, degraded: true, reason };
    }
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(SPOT_TIMEOUT_MS),
    });
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => null);
      const reason =
        body && typeof body === "object" && typeof (body as { reason?: unknown }).reason === "string"
          ? ((body as { reason: string }).reason)
          : `侧车响应 ${res.status}`;
      return { ok: false, degraded: true, reason };
    }
    const body: unknown = await res.json();
    if (body && typeof body === "object" && (body as { ok?: unknown }).ok === true) {
      const data = (body as { data?: { stocks?: unknown; fetched_at?: unknown } }).data;
      const stocks = normalizeSpotItems(data?.stocks);
      const fetchedAt =
        typeof (body as { fetched_at?: unknown }).fetched_at === "string"
          ? ((body as { fetched_at: string }).fetched_at)
          : "";
      return { ok: true, degraded: false, fetchedAt, stocks };
    }
    const reason =
      body && typeof body === "object" && typeof (body as { reason?: unknown }).reason === "string"
        ? ((body as { reason: string }).reason)
        : "侧车响应结构不符（ok!=true）";
    return { ok: false, degraded: true, reason };
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    return { ok: false, degraded: true, reason: `侧车不可达：${msg}` };
  }
};

/**
 * 拉取全市场实时快照（默认实现：HTTP 侧车；永不抛出，失败返回 ok:false）。
 * 测试用 createAkshareSpotClient({ fetchSpot }) 注入替身。
 */
export function createAkshareSpotClient(deps: { fetchSpot?: FetchSpot } = {}) {
  const fetchSpotFn: FetchSpot = deps.fetchSpot ?? httpFetchSpot;
  let lastDegraded = false;
  const fetchSpot: FetchSpot = async () => {
    try {
      const r = await fetchSpotFn();
      lastDegraded = !r.ok;
      return r;
    } catch (err) {
      lastDegraded = true;
      return { ok: false, degraded: true, reason: `fetchSpot 异常：${(err as Error).message ?? err}` };
    }
  };
  return { fetchSpot, lastDegraded: () => lastDegraded };
}

/** 进程级单例（spot.ts 涨幅榜用；默认走 HTTP 侧车） */
export const akshareSpot = createAkshareSpotClient();
export const fetchSpot: FetchSpot = akshareSpot.fetchSpot;

// ---------------------------------------------------------------------------
// industry-map（board-fe-2 §1-②）：侧车 GET /industry-map 客户端（对齐既有风格）
// 覆盖范围（PM 口径④）：仅 A 股（SH/SZ/BJ）；港股/美股无可用免费源——如实缺口，不虚构。
// ---------------------------------------------------------------------------

/** 侧车 /industry-map 返回的行业映射载荷 */
export interface IndustryMapData {
  count: number;
  mapping: Record<string, string>;
  source: string;
}

export type IndustryMapResult =
  | { ok: true; degraded: false; data: IndustryMapData }
  | { ok: false; degraded: true; reason: string };

export type FetchIndustryMap = () => Promise<IndustryMapResult>;

/** 行业映射容错规整：仅保留 code→非空字符串 行；非法行丢弃（不虚构） */
export function normalizeIndustryMap(raw: unknown): IndustryMapData {
  const rec = (raw ?? {}) as Partial<Record<string, unknown>>;
  const mappingRaw = rec.mapping;
  const mapping: Record<string, string> = {};
  if (mappingRaw && typeof mappingRaw === "object" && !Array.isArray(mappingRaw)) {
    for (const [code, industry] of Object.entries(mappingRaw as Record<string, unknown>)) {
      if (typeof code === "string" && code && typeof industry === "string" && industry.trim()) {
        mapping[code] = industry.trim();
      }
    }
  }
  return {
    count: typeof rec.count === "number" && Number.isFinite(rec.count) ? rec.count : Object.keys(mapping).length,
    mapping,
    source: typeof rec.source === "string" && rec.source ? rec.source : "unknown",
  };
}

/** 默认网络实现：GET {base}/industry-map，超时 8s（全量映射较重），失败降级不抛出 */
export const httpFetchIndustryMap: FetchIndustryMap = async () => {
  try {
    const url = new URL("/industry-map", akshareBaseUrl());
    // 行业映射一次性拉取（非交互面），不走网关重试预算约束，直连降级语义与旧路径一致
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => null);
      const reason =
        body && typeof body === "object" && typeof (body as { reason?: unknown }).reason === "string"
          ? ((body as { reason: string }).reason)
          : `侧车响应 ${res.status}`;
      return { ok: false, degraded: true, reason };
    }
    const body: unknown = await res.json();
    if (body && typeof body === "object" && (body as { ok?: unknown }).ok === true) {
      return { ok: true, degraded: false, data: normalizeIndustryMap((body as { data?: unknown }).data) };
    }
    const reason =
      body && typeof body === "object" && typeof (body as { reason?: unknown }).reason === "string"
        ? ((body as { reason: string }).reason)
        : "侧车响应结构不符（ok!=true）";
    return { ok: false, degraded: true, reason };
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    return { ok: false, degraded: true, reason: `侧车不可达：${msg}` };
  }
};

/**
 * 行业映射结果进程缓存（TTL 24h；行业重分类低频）。降级结果不缓存。
 * 测试钩子 _resetIndustryMapCache。
 */
const INDUSTRY_MAP_TTL_MS = 24 * 3600_000;
let industryMapCache: { at: number; data: IndustryMapData } | null = null;

/** 测试钩子：清空进程缓存 */
export function _resetIndustryMapCache(): void {
  industryMapCache = null;
}

export function createAkshareIndustryClient(deps: { fetchIndustryMap?: FetchIndustryMap } = {}) {
  const fetchIndustryMapFn: FetchIndustryMap = deps.fetchIndustryMap ?? httpFetchIndustryMap;
  let lastDegraded = false;
  const fetchIndustryMap: FetchIndustryMap = async () => {
    if (industryMapCache && Date.now() - industryMapCache.at < INDUSTRY_MAP_TTL_MS) {
      return { ok: true, degraded: false, data: industryMapCache.data };
    }
    try {
      const r = await fetchIndustryMapFn();
      lastDegraded = !r.ok;
      if (r.ok && r.data.mapping && Object.keys(r.data.mapping).length > 0) {
        industryMapCache = { at: Date.now(), data: r.data }; // 空映射不缓存（不虚构覆盖面）
      }
      return r;
    } catch (err) {
      lastDegraded = true;
      return { ok: false, degraded: true, reason: `fetchIndustryMap 异常：${(err as Error).message ?? err}` };
    }
  };
  return { fetchIndustryMap, lastDegraded: () => lastDegraded };
}

/** 进程级单例（industry.ts 回填用；默认走 HTTP 侧车） */
export const akshareIndustry = createAkshareIndustryClient();
export const fetchIndustryMap: FetchIndustryMap = akshareIndustry.fetchIndustryMap;
