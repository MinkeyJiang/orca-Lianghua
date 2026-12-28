/**
 * 实时取数与看板自动刷新（rt-dashboard-v1 · 后端 §2 · 分支 feat/rt-be-1）
 * ================================
 * 三个端点的 handler 逻辑（路由接线在 index.ts，沿用现有 app.get + wrap 风格）：
 * - GET /api/realtime/quotes?codes=SH512480,SZ159915
 * - GET /api/realtime/session
 * - GET /api/realtime/health
 *
 * 红线（任务书 §0，本模块逐条落实）：
 * - 绝不虚构数据：取数失败/门禁拒绝/熔断 → 降级信封 {ok:false,degraded:true,reason}；
 *   逐标的失败码进 failed；字段缺值 null（不造 0 不造名字，Stock 契约没有的
 *   open/volume/amount 一律 null 显式缺省）；
 * - 复用 sourceGateway 门禁/熔断/预算：stock-api auto 链路复用 quotes.ts getQuotes
 *   （内部已过 eastmoney-push2/quote 网关门禁，retries:0 首试即降）；ifind 级复用
 *   ifindShadowFetch（v19 登记 gate 内置：非 active/explore → fail-closed 不打源）；
 * - 进程 TTL 缓存 + single-flight（复用 spot.ts 30s 缓存模式；缓存命中也回 ageMs；
 *   降级结果不缓存——源恢复后下一请求立即可用）；
 * - 测试不触网：取数依赖（autoGetStocks / ifindFetch / now / db）全部可注入；
 * - 生产库零写入（worker 会话红线）：本模块自身只读 db（clean_revision 读侧 /
 *   source_registry 读侧）；ifind 影子取数的证据链写入是 ifindAdapter 既有语义
 *   （调用方传入 db，purpose=explore 探索链路，任务书 §2.2 明示复用该 adapter）。
 *
 * 已知局限（§2.4 披露义务）：
 * - 库内无交易日历表（migrations v1..v21 无 trading_day/trade_calendar 表），
 *   isTradingDay 用「周一~五」工作日启发式（与 scan.ts isTradingDay 的日历缺失
 *   回退口径一致）；法定节假日会误判 isTradingDay=true（前端冻结机制兜底）；
 *   日历表落库后仅需在 isTradingDayHeuristic 处接真日历，纯函数判定不受影响；
 * - ifind quote 单次一标的（ifindShadowFetch 契约），批量 N 标的 = N 次 CLI 调用；
 *   30s TTL 缓存控频；CLI 未装/失败 → 逐标的降级到 stock-api auto，不影响可用性；
 * - stock-api auto 兜底的 Stock 契约无 open/volume/amount 字段 → null（不虚构），
 *   契约例中的这三个字段在 auto 来源行恒为 null（ifind 来源行可得才填）。
 */

import type Database from "better-sqlite3";
import { normalizeCode, HttpError } from "../shared/codes.js";
import type { Stock } from "../shared/types.js";
import { getQuotes } from "./quotes.js";
import { getDb } from "./db.js";
import { sharedGateway } from "./gateway/sourceGateway.js";
import {
  ifindShadowFetch,
  type IfindShadowFetchResult,
  type IfindAdapterDeps,
} from "./hithink/ifindAdapter.js";

// ---------------------------------------------------------------------------
// 会话判定（§1.2）：独立纯函数模块（§2.4：可被前端脚本复用逻辑做对照测试）
// ---------------------------------------------------------------------------

/** 交易时段（§1.2 契约词表） */
export type TradingSession = "pre" | "open" | "break" | "lunch" | "closed";

/** 时段边界（北京时间 HH:MM；供前端复用对照） */
export const SESSION_BOUNDARIES = {
  preStart: "09:15",
  preEnd: "09:25",
  openStart: "09:30",
  lunchStart: "11:30",
  lunchEnd: "13:00",
  openEnd: "15:00",
} as const;

export interface SessionInfo {
  session: TradingSession;
  /** 下一时段边界（HH:MM，北京时间）；closed 且无下一边界（收盘后/非交易日）→ null */
  nextBoundary: string | null;
  isTradingDay: boolean;
  tz: "Asia/Shanghai";
  /** 服务器当前时刻（带 +08:00 偏移的 ISO；§1.2 契约字段） */
  serverTime: string;
}

/** HH:MM → 当日分钟数 */
function hmToMinutes(hm: string): number {
  const [h, m] = hm.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

/**
 * 纯函数：按北京时间分钟数判时段（无 IO 无时钟；前端可复制同逻辑做对照测试）。
 * §1.2 契约：09:15-09:25 pre / 09:30-11:30 open / 11:30-13:00 lunch /
 * 13:00-15:00 open / 其余 closed（09:25-09:30 集合竞价间隙判 break）。
 */
export function sessionOfMinutes(minutes: number, isTradingDay: boolean): SessionInfo {
  const preStart = hmToMinutes(SESSION_BOUNDARIES.preStart); // 555
  const preEnd = hmToMinutes(SESSION_BOUNDARIES.preEnd); // 565
  const openStart = hmToMinutes(SESSION_BOUNDARIES.openStart); // 570
  const lunchStart = hmToMinutes(SESSION_BOUNDARIES.lunchStart); // 690
  const lunchEnd = hmToMinutes(SESSION_BOUNDARIES.lunchEnd); // 780
  const openEnd = hmToMinutes(SESSION_BOUNDARIES.openEnd); // 900
  const tz = "Asia/Shanghai" as const;
  const serverTime = ""; // 由 getSessionInfo 补齐（纯函数不做时钟读取）
  if (!isTradingDay) return { session: "closed", nextBoundary: null, isTradingDay, tz, serverTime };
  if (minutes < preStart) return { session: "closed", nextBoundary: SESSION_BOUNDARIES.preStart, isTradingDay, tz, serverTime };
  if (minutes < preEnd) return { session: "pre", nextBoundary: SESSION_BOUNDARIES.openStart, isTradingDay, tz, serverTime };
  if (minutes < openStart) return { session: "break", nextBoundary: SESSION_BOUNDARIES.openStart, isTradingDay, tz, serverTime };
  if (minutes < lunchStart) return { session: "open", nextBoundary: SESSION_BOUNDARIES.lunchStart, isTradingDay, tz, serverTime };
  if (minutes < lunchEnd) return { session: "lunch", nextBoundary: SESSION_BOUNDARIES.lunchEnd, isTradingDay, tz, serverTime };
  if (minutes < openEnd) return { session: "open", nextBoundary: SESSION_BOUNDARIES.openEnd, isTradingDay, tz, serverTime };
  return { session: "closed", nextBoundary: null, isTradingDay, tz, serverTime };
}

/**
 * 交易日判定：库内无交易日历表（v21 止无 trading_day/trade_calendar 表）→
 * 工作日启发式（周一~五）；节假日误判 open 由前端冻结机制兜底（§2.4 披露）。
 * 日历表落库后在此接真日历（纯函数签名不变）。
 */
export function isTradingDayHeuristic(dateIso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) return false;
  // 真实日历日校验（index.ts isValidCalendarDate 同款）：Date.parse 会把
  // 2026-02-31 滚动成 3 月，仅靠正则拦不住，必须回写比对
  const d = new Date(`${dateIso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  if (d.toISOString().slice(0, 10) !== dateIso) return false;
  const day = d.getUTCDay(); // 0=周日 6=周六
  return day >= 1 && day <= 5;
}

/** GET /api/realtime/session 的 handler 逻辑（deps.now 可注入；纯判定不触网不写库） */
export function getSessionInfo(deps: { now?: () => number } = {}): SessionInfo {
  const nowMs = deps.now ?? (() => Date.now());
  // 北京时间（UTC+8）折算：服务端任意时区口径一致（与 beijingToday 同风格）
  const shifted = new Date(nowMs() + 8 * 3600_000);
  const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  const today = shifted.toISOString().slice(0, 10);
  const info = sessionOfMinutes(minutes, isTradingDayHeuristic(today));
  return { ...info, serverTime: offsetIso(nowMs()) };
}

// ---------------------------------------------------------------------------
// 行情（§1.1）：TTL 缓存 + single-flight + ifind 优先 / stock-api auto 兜底
// ---------------------------------------------------------------------------

/** 契约来源标注（§1.1 词表；stock-api StockSource 映射见 sourceOfStock） */
export type RtQuoteSource = "hithink-ifind" | "eastmoney-push2" | "tencent" | "sina";

/** 实时行情行（§1.1 契约字段；缺值 null 不虚构） */
export interface RtQuote {
  code: string;
  name: string | null;
  now: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  prevClose: number | null;
  pctChg: number | null;
  volume: number | null;
  amount: number | null;
  source: RtQuoteSource;
  /** 上游数据就绪时间（可得才带；来源未给则 null） */
  sourceTime: string | null;
  /** 相对服务器当前时刻的数据年龄（ms；缓存命中也回当前 ageMs） */
  ageMs: number;
  /** 单标的降级标注（来源侧业务校验/字段缺失） */
  degraded: boolean;
}

export interface RtQuotesResult {
  ok: boolean;
  degraded: boolean;
  reason?: string;
  serverTime: string;
  quotes: RtQuote[];
  failed: string[];
}

/** Node 侧行情缓存 TTL（§1.1：复用 spot.ts 30s 缓存模式） */
export const RT_QUOTES_TTL_MS = 30_000;

/** quotes 单批标的上限（防误传全量码表打爆上游；超限路由层 400） */
export const RT_QUOTES_MAX_CODES = 50;

interface QuotesCacheEntry {
  at: number;
  result: RtQuotesResult;
}

/** 进程缓存：按码表（排序归一后 join）分键；single-flight：同键在途合并 */
const quotesCache = new Map<string, QuotesCacheEntry>();
const quotesInflight = new Map<string, Promise<RtQuotesResult>>();

/** 测试钩子：清空进程缓存与在途请求（不导出给路由） */
export function _resetRtQuotesCache(): void {
  quotesCache.clear();
  quotesInflight.clear();
}

/** 测试夹具：在指定库造一条 ifind clean_revision 行（回 payload_std JSON）；返回行 id */
export function _seedIfindCleanRow(
  db: Database.Database,
  payloadRow: IfindCleanPayloadRow,
  opts: { isolated?: boolean } = {},
): number {
  // raw_id 外键真实存在：先造 raw_revision 行（gate 行从 source_registry 取）
  const src = db.prepare("SELECT id FROM source_registry WHERE provider='ifind' AND domain='quote' ORDER BY id DESC LIMIT 1").get() as { id: number } | undefined;
  if (!src) throw new Error("夹具前提：source_registry 缺 ifind/quote 行（v19 迁移应已登记）");
  const rawInfo = db.prepare(
    `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, ingested_at, response_digest, payload, last_checked_at)
     VALUES (?, ?, 'quote', '2026-12-28T09:59:30+08:00', '2026-12-28T10:00:00+08:00', 'test-digest', '{}', '2026-12-28T10:00:00+08:00')`,
  ).run(src.id, payloadRow.instrumentId);
  const info = db.prepare(
    `INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks, isolated, isolation_reason)
     VALUES (?, 'hithink-1b-v1', '元/股', ?, '{}', ?, ?)`,
  ).run(
    Number(rawInfo.lastInsertRowid),
    JSON.stringify({ provenance: { provider: "ifind", adapterVersion: "v1-api", endpoint: "market.snapshot", requestId: null, ingestedAt: "2026-12-28T10:00:00+08:00" }, rows: [payloadRow] }),
    opts.isolated ? 1 : 0,
    opts.isolated ? (payloadRow.invalidReason ?? "校验失败") : null,
  );
  return Number(info.lastInsertRowid);
}

/** 取数依赖注入（测试不触网；缺省用真实链路） */
export interface RtQuotesDeps {
  /** 时钟（epoch ms；测试固定） */
  now?: () => number;
  /** stock-api auto 批量取数（缺省复用 quotes.ts getQuotes——内部已过网关门禁） */
  autoGetStocks?: (codes: string[]) => Promise<Stock[]>;
  /** ifind 影子取数（缺省真实 ifindShadowFetch；测试注入替身） */
  ifindFetch?: typeof ifindShadowFetch;
  /** db（缺省 getDb()；测试传 :memory: 真迁移库） */
  db?: Database.Database;
}

/** 数值规整：undefined/null/NaN/Infinity → null（不虚构 0） */
function toNum(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 时刻带偏移 ISO（+08:00；与网关 offsetIso 同口径） */
function offsetIso(ms: number): string {
  const shifted = new Date(ms + 8 * 3600_000);
  return `${shifted.toISOString().slice(0, 19)}+08:00`;
}

/** stock-api source 字段 → 契约来源标注 */
function sourceOfStock(s: Stock): RtQuoteSource {
  if (s.source === "tencent") return "tencent";
  if (s.source === "sina") return "sina";
  return "eastmoney-push2"; // eastmoney 或缺省（quote 域登记口径）
}

/** ifind clean_revision.payload_std 的行视图（ifindAdapter commitEvidence 落库形状） */
interface IfindCleanPayloadRow {
  eventAt: string;
  instrumentId: string;
  std: Partial<Record<"lastPrice" | "priceChange" | "priceChangeRatioPct" | "openPrice" | "highPrice" | "lowPrice" | "prevPrice" | "volume" | "turnover", number | null>>;
  valid: boolean;
  invalidReason?: string | null;
}

/** 读侧：clean_revision.payload_std（ifind 成功信封只回 id，值在读侧取回） */
function readIfindCleanRow(db: Database.Database, cleanRevisionId: number): IfindCleanPayloadRow | null {
  try {
    const row = db.prepare("SELECT payload_std FROM clean_revision WHERE id = ?").get(cleanRevisionId) as
      | { payload_std: string }
      | undefined;
    if (!row) return null;
    const parsed = JSON.parse(row.payload_std) as { rows?: IfindCleanPayloadRow[] };
    const first = Array.isArray(parsed.rows) ? parsed.rows[0] : undefined;
    return first ?? null;
  } catch {
    return null; // 载荷损坏：按取数失败处理（不虚造），落到 auto 兜底
  }
}

/** ifind clean 行 → RtQuote（字段映射；业务校验失败行返回 null = 不采用） */
function ifindRowToRt(code: string, row: IfindCleanPayloadRow, nowMs: number): RtQuote | null {
  if (!row.valid) return null; // isolated 行（low>high 等业务校验失败）不采用不虚构
  const now = toNum(row.std.lastPrice);
  if (now == null || now <= 0) return null; // 无有效价 = 不可用（不虚构），落 auto 兜底
  return {
    code,
    name: null, // ifind snapshot 契约无名称字段——不虚构（前端以 stock_meta/自选名补充）
    now,
    open: toNum(row.std.openPrice),
    high: toNum(row.std.highPrice),
    low: toNum(row.std.lowPrice),
    prevClose: toNum(row.std.prevPrice),
    pctChg: toNum(row.std.priceChangeRatioPct),
    volume: toNum(row.std.volume),
    amount: toNum(row.std.turnover),
    source: "hithink-ifind",
    sourceTime: row.eventAt ?? null,
    ageMs: Math.max(0, nowMs - (Date.parse(row.eventAt) || nowMs)),
    degraded: false,
  };
}

/**
 * GET /api/realtime/quotes 的 handler 逻辑。
 * 取数优先级（§2.2）：ifind 侧车（现有 ifindAdapter，gate 内置）→ stock-api auto
 * （腾讯→新浪→东财；复用 quotes.ts getQuotes——内部走网关门禁，首试即降）。
 * 同源批次优先（§1.1）：先 ifind 逐标的，缺谁再走 auto 单批补齐。
 * 降级语义（§0.5）：全部失败 → {ok:false,degraded:true,reason,failed}；
 * 部分成功 → 成功行逐标的带 source，失败码进 failed（不虚构）。
 * 全部码非法 → HttpError 400（与 quotes.ts 行为对齐：调用方错误非源降级）。
 */
export async function getRtQuotes(codesRaw: string[], deps: RtQuotesDeps = {}): Promise<RtQuotesResult> {
  const now = deps.now ?? (() => Date.now());

  // 1) 码表归一：非法码进 failed（不中断批次）；全部非法 → 400
  const codes: string[] = [];
  const invalidCodes: string[] = [];
  for (const c of codesRaw) {
    const norm = normalizeCode(c);
    if (!norm) {
      if (!invalidCodes.includes(c)) invalidCodes.push(c);
      continue;
    }
    if (!codes.includes(norm.code)) codes.push(norm.code);
  }
  if (codes.length === 0) {
    throw new HttpError(400, `无有效的股票代码：${codesRaw.join(",") || "(空)"}`);
  }

  // 2) 缓存键：归一码 + 非法码一起排序（同码表同键；failed 形状不同则键不同）
  const cacheKey = [...codes, ...invalidCodes].sort().join(",");

  // 3) TTL 缓存命中：ageMs 重算为「缓存写入时刻→现在」（缓存命中也回 ageMs）
  const cached = quotesCache.get(cacheKey);
  if (cached && now() - cached.at < RT_QUOTES_TTL_MS) {
    const ageMs = Math.max(0, now() - cached.at);
    return {
      ...cached.result,
      serverTime: offsetIso(now()),
      quotes: cached.result.quotes.map((q) => ({ ...q, ageMs })),
    };
  }

  // 4) single-flight：同键并发合并（同一码表并发只打一轮上游）
  const existing = quotesInflight.get(cacheKey);
  if (existing) return existing;

  const run = (async (): Promise<RtQuotesResult> => {
    const quotes: RtQuote[] = [];
    const failed = new Set<string>(invalidCodes);
    const pending = new Set(codes);

    // ---- 第一优先：ifind 侧车（§2.2；gate 在 adapter 内：非 active/explore → fail-closed）----
    let db: Database.Database | null = null;
    try {
      db = deps.db ?? getDb();
    } catch {
      db = null; // 未开库（早期单测路径）：跳过 ifind 级
    }
    if (db) {
      const ifindFetch = deps.ifindFetch ?? ifindShadowFetch;
      const ifindDeps: IfindAdapterDeps = { db };
      const results = await Promise.allSettled(
        codes.map(async (code) => ({ code, r: await ifindFetch({ domain: "quote", assetClass: "stock", instrumentId: code }, ifindDeps) })),
      );
      for (const res of results) {
        if (res.status !== "fulfilled") continue;
        const { code, r } = res.value;
        const okResult = r as IfindShadowFetchResult & { cleanRevisionId?: number };
        if (!r.ok || okResult.cleanRevisionId == null) continue; // 失败/未落证据 → 留给 auto
        const cleanRow = readIfindCleanRow(db, okResult.cleanRevisionId);
        if (!cleanRow || !cleanRow.valid) continue; // 载荷不可读/业务校验失败行 → 不采用不虚构，auto 兜底
        const q = ifindRowToRt(code, cleanRow, now());
        if (q) {
          quotes.push(q);
          pending.delete(code);
        }
        // valid=false / 无有效价 → 不采用（业务校验失败的数据不进看板），留给 auto
      }
    }

    // ---- 兜底：stock-api auto（腾讯→新浪→东财；quotes.ts 内部走网关门禁+熔断语义）----
    if (pending.size > 0) {
      try {
        const fetchAuto = deps.autoGetStocks ?? (async (cs: string[]) => (await getQuotes(cs)).quotes);
        const batch = await fetchAuto([...pending]);
        const byCode = new Map(batch.map((s) => [s.code.toUpperCase(), s]));
        for (const code of [...pending]) {
          const s = byCode.get(code);
          if (!s) continue; // auto 没回该码 → 留在 failed
          // 占位行不采用（全零价/占位名——quotes.ts isUsableQuote 同口径）
          const hasPrice = Number.isFinite(s.now) && s.now > 0;
          const hasName = Boolean(s.name) && s.name !== "---";
          if (!hasPrice && !hasName) continue;
          quotes.push({
            code,
            name: hasName ? s.name : null,
            now: hasPrice ? toNum(s.now) : null,
            // Stock 契约无 open/volume/amount 字段——null 显式（不虚构，§0.5）
            open: null,
            high: toNum(s.high),
            low: toNum(s.low),
            prevClose: toNum(s.yesterday),
            // stock-api percent=小数（0.01=1%）→ 契约 pctChg=已乘百口径
            pctChg: toNum(s.percent != null ? s.percent * 100 : null),
            volume: null,
            amount: null,
            source: sourceOfStock(s),
            sourceTime: null,
            ageMs: 0,
            degraded: !hasPrice, // 只有名没有价 = 降级行（前端按缺价标注）
          });
          pending.delete(code);
        }
      } catch {
        // auto 整体失败：全部留 failed（不虚构）
      }
    }

    for (const code of pending) failed.add(code);
    const allFailed = quotes.length === 0;
    const result: RtQuotesResult = {
      ok: !allFailed,
      degraded: quotes.some((q) => q.degraded) || failed.size > 0,
      ...(allFailed ? { reason: `全部标的取数失败（降级，不虚构数据）：${[...failed].join(",") || "上游不可用"}` } : {}),
      serverTime: offsetIso(now()),
      quotes,
      failed: [...failed],
    };
    // 全失败 = 降级结果不缓存（spot.ts 同语义：源恢复后下一请求立即可用）
    if (!allFailed) {
      quotesCache.set(cacheKey, { at: now(), result });
    }
    return result;
  })();

  quotesInflight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    quotesInflight.delete(cacheKey);
  }
}

// ---------------------------------------------------------------------------
// 健康（§1.3）：复用 source_registry / source_check_log / 网关熔断读侧
// ---------------------------------------------------------------------------

export interface RtHealthSource {
  provider: string;
  domain: string;
  status: "ok" | "degraded" | "circuit-open" | "unknown";
  lastCheckAt?: string | null;
  latencyMs?: number | null;
  circuitOpen: boolean;
  note?: string | null;
}

export interface RtHealthResult {
  serverTime: string;
  sources: RtHealthSource[];
}

/** 健康面板覆盖的源域（§1.3：全部为 source_registry 已登记行；sina 属 stock-api auto
 * 链内回退、无独立登记行，不出现在健康面板——报告披露） */
const HEALTH_SOURCES: readonly { provider: string; domain: string }[] = [
  { provider: "ifind", domain: "quote" },
  { provider: "eastmoney-push2", domain: "quote" },
  { provider: "tencent-tx", domain: "daily-kline" },
  { provider: "tencent-tx", domain: "factor" },
  { provider: "akshare-sidecar", domain: "meta" },
  { provider: "akshare-sidecar", domain: "calendar" },
];

/**
 * GET /api/realtime/health 的 handler 逻辑（读侧复用，不新写健康数据）：
 * - source_registry：登记行存在性 + status/entitlement（读）；
 * - source_check_log：最近一次检查时间/延迟/结果（pass=ok / fail=degraded / 无记录=unknown）；
 * - 网关熔断状态：sharedGateway().state()（cooldown=circuit-open）。
 * 库/网关不可用（早期单测路径）→ status=unknown（不虚构健康）。
 */
export function getRtHealth(deps: { now?: () => number; db?: Database.Database } = {}): RtHealthResult {
  const nowMs = deps.now ?? (() => Date.now());
  let db: Database.Database | null = null;
  try {
    db = deps.db ?? getDb();
  } catch {
    db = null;
  }
  let circuitOpenForKey: (key: string) => boolean = () => false;
  try {
    // 网关不可用（未开库早期单测）→ 熔断列全部 false（不虚构，列语义=读侧不可知）
    const gw = sharedGateway();
    circuitOpenForKey = (key) => gw.state(key) === "cooldown";
  } catch {
    circuitOpenForKey = () => false;
  }

  const sources: RtHealthSource[] = HEALTH_SOURCES.map(({ provider, domain }) => {
    const circuitOpen = circuitOpenForKey(`${provider}:${domain}`);
    if (!db) {
      return { provider, domain, status: "unknown", lastCheckAt: null, latencyMs: null, circuitOpen, note: "db 不可用（未开库）" };
    }
    if (circuitOpen) {
      return { provider, domain, status: "circuit-open", lastCheckAt: null, latencyMs: null, circuitOpen, note: "网关熔断冷却期（连续失败停 60 秒）" };
    }
    const reg = db
      .prepare("SELECT id, status, entitlement_status FROM source_registry WHERE provider = ? AND domain = ? ORDER BY id DESC LIMIT 1")
      .get(provider, domain) as { id: number; status: string | null; entitlement_status: string | null } | undefined;
    if (!reg) {
      return { provider, domain, status: "unknown", lastCheckAt: null, latencyMs: null, circuitOpen, note: "source_registry 无登记行" };
    }
    if (reg.status !== "active") {
      return { provider, domain, status: "unknown", lastCheckAt: null, latencyMs: null, circuitOpen, note: `登记状态 ${reg.status ?? "null"}（非 active）` };
    }
    const last = db
      .prepare("SELECT checked_at, result, latency_ms FROM source_check_log WHERE source_id = ? ORDER BY id DESC LIMIT 1")
      .get(reg.id) as { checked_at: string; result: string; latency_ms: number | null } | undefined;
    if (!last) {
      return { provider, domain, status: "unknown", lastCheckAt: null, latencyMs: null, circuitOpen, note: "尚无检查记录（source_check_log 空）" };
    }
    const entitled = reg.entitlement_status === "denied" || reg.entitlement_status === "expired";
    return {
      provider,
      domain,
      status: last.result === "pass" ? "ok" : "degraded",
      lastCheckAt: last.checked_at,
      latencyMs: last.latency_ms,
      circuitOpen,
      note: entitled ? `entitlement=${reg.entitlement_status}` : null,
    };
  });

  return { serverTime: offsetIso(nowMs()), sources };
}
