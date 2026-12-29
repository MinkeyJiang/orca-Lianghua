/* ============================================================
 * public/refresh.js — 实时看板统一自动刷新模块（rt-dashboard-v1 §3）
 * ============================================================
 * 纯原生 JS 单例模块（无框架、无构建步骤），全页共享：
 *  - 分档频率：index/行情面 15s；strategy/signals 30s；recommend/workspace 60s
 *  - 时段联动（/api/realtime/session）：open→按档位轮询；pre/lunch/break→60s；
 *    closed→停轮询+冻结标注；session 接口失败→沿用上一已知状态继续，不瘫
 *    且静默（不产生任何 error 级日志；端点契约上可选，fe-only 部署态 404 属
 *    预期，配合 verify-playwright.ts 的窄过滤保证 verify:playwright 全绿）
 *    （首启尚无服务端状态时，用 computeSession 本地启发式（与后端 §1 口径一致，
 *    节假日会误判 open——前端冻结机制兜底，局限与后端同源披露））
 *  - 旧数据冻结：数据 ageMs 超阈值（3×档位）或接口 degraded/failed →
 *    显示「数据可能滞后 · 最后更新 HH:MM:SS · 来源 xxx」角标，不清空旧数据
 *  - 手动刷新：全页统一按钮，点击即刷并重置计时；in-flight 防抖不叠加
 *  - 页面隐藏暂停：visibilitychange hidden→暂停，回前台→立即刷一次
 *
 * 契约（§1）：GET /api/realtime/quotes、GET /api/realtime/session。
 * 行情取数封装 fetchRealtimeQuotes()：优先新契约端点，404/失败自动回退既有
 * /api/quotes（旧 Stock 形态），保证后端 feat/rt-be-1 合并前后页面都可用。
 * session 取数同理为契约上的可选端点：fe-only 部署态（后端无 /api/realtime/*）
 * 404/网络失败一律静默降级（沿用上一已知状态/本地启发式，不瘫、不产生任何
 * error 级日志），轮询持续重试直至后端合并后自动接入。
 *
 * 页面接入：
 *   import { register } from "/refresh.js";
 *   register({ id: "strategy", tick: () => loadBoard({ soft: true }) });
 * tick() 返回 { ok, degraded?, failedCount?, ageMs?, source? }（异常按 ok:false）。
 *
 * 开发期 fixture 注入（§3.4）：设置 window.__RT_FIXTURES__ = { session, quotes }
 * 后，session/行情取数改读注入对象（页面可注入 mock 验证冻结/降级/会话三态）。
 * ============================================================ */

/* ---------- §3.1 分档频率 ---------- */
export const TIER_MS = {
  index: 15000,     // 看板首页
  market: 15000,    // 行情面（market.html 建设中，预留）
  strategy: 30000,  // 策略
  signals: 30000,   // 信号
  recommend: 60000, // 推荐
  workspace: 60000, // 工作区
};

/** 未知页面按最保守 60s */
export const DEFAULT_TIER_MS = 60000;

/** pre/lunch/break 时段的统一降频轮询间隔（§3.1 时段联动） */
export const SESSION_FALLBACK_MS = 60000;

/** session 状态轮询间隔（独立于数据轮询） */
export const SESSION_POLL_MS = 60000;

/** 旧数据冻结阈值倍数：ageMs > 3×档位 → 滞后角标 */
export const STALE_FACTOR = 3;

/** §1 契约合法 session 枚举 */
export const SESSION_NAMES = ["pre", "open", "break", "lunch", "closed"];

/** §1 契约合法行情来源枚举（来源标注用） */
export const REALTIME_SOURCES = ["hithink-ifind", "eastmoney-push2", "tencent", "sina"];

/** §1 枚举的 Set 形态（测试与运行时校验共用） */
export const REALTIME_SOURCE_SET = new Set(REALTIME_SOURCES);

export function tierForPath(pathname) {
  const id = defaultIdForPath(pathname);
  return TIER_MS[id] ?? DEFAULT_TIER_MS;
}

export function defaultIdForPath(pathname) {
  let p = String(pathname || "/").split("?")[0];
  p = p.replace(/\.html$/i, "").replace(/^\/+/, "").replace(/\/+$/, "");
  if (p === "" || p === "index") return "index";
  return p;
}

/* ---------- 会话联动（纯函数，node tsx --test 与后端口径对照） ---------- */

/** 时段→数据轮询间隔。closed→0（停轮询）；未知/缺失→按档位（不瘫）。 */
export function dataIntervalMs(tierMs, sessionName) {
  switch (sessionName) {
    case "open":
      return tierMs;
    case "pre":
    case "lunch":
    case "break":
      return SESSION_FALLBACK_MS;
    case "closed":
      return 0;
    default:
      return tierMs;
  }
}

/** 北京时间分量（UTC+8 固定偏移，与后端 beijingToday 口径一致） */
export function beijingParts(dateMs) {
  const d = new Date(Number(dateMs) + 8 * 3600 * 1000);
  const iso = d.toISOString(); // 折算后按 UTC 字段读，即北京时间
  return {
    date: iso.slice(0, 10),
    hh: Number(iso.slice(11, 13)),
    mm: Number(iso.slice(14, 16)),
    ss: Number(iso.slice(17, 19)),
    weekday: d.getUTCDay(), // 0=周日 6=周六
  };
}

/**
 * 本地 session 启发式（§1 口径的客户端镜像，仅作服务端状态缺失时的初始/兜底值）：
 * 交易时段：工作日 09:15-09:25 pre / 09:30-11:30 open / 11:30-13:00 lunch /
 * 13:00-15:00 open / 其余 closed。半开区间 [start, end)。
 * 局限披露：工作日启发式，节假日会误判 open（真日历在后端；前端冻结机制兜底）。
 */
export function computeSession(dateMs) {
  const p = beijingParts(dateMs);
  const isTradingDay = p.weekday >= 1 && p.weekday <= 5;
  const mins = p.hh * 60 + p.mm;
  let session = "closed";
  if (isTradingDay) {
    if (mins >= 9 * 60 + 15 && mins < 9 * 60 + 25) session = "pre"; // 09:15-09:25
    else if (mins >= 9 * 60 + 30 && mins < 11 * 60 + 30) session = "open"; // 09:30-11:30
    else if (mins >= 11 * 60 + 30 && mins < 13 * 60) session = "lunch"; // 11:30-13:00
    else if (mins >= 13 * 60 && mins < 15 * 60) session = "open"; // 13:00-15:00
  }
  return { session, isTradingDay, tz: "Asia/Shanghai" };
}

/* ---------- 冻结判定（纯函数） ---------- */

/** 有效数据年龄：max(距上次成功刷新, 契约 payload ageMs)；尚无成功刷新→Infinity */
export function effectiveAgeMs(nowMs, lastSuccessAt, payloadAgeMs) {
  const since = lastSuccessAt == null ? Infinity : Math.max(0, Number(nowMs) - Number(lastSuccessAt));
  return Math.max(since, Number(payloadAgeMs) || 0);
}

export function isStaleAge(ageMs, tierMs) {
  return ageMs > STALE_FACTOR * Number(tierMs);
}

/** tick 结果是否应触发滞后冻结：失败/降级/有 failed 标的/年龄超阈值 */
export function isStaleResult(result, tierMs, nowMs, lastSuccessAt) {
  if (!result || !result.ok) return true;
  if (result.degraded) return true;
  if ((Number(result.failedCount) || 0) > 0) return true;
  if (lastSuccessAt == null) return true;
  return isStaleAge(effectiveAgeMs(nowMs, lastSuccessAt, result.ageMs), tierMs);
}

/* ---------- 行情契约封装（§1 quotes → 页面 legacy 形态适配） ---------- */

/** 契约单条行情 → 既有 /api/quotes（Stock）形态字段映射 */
export function normalizeRealtimeQuote(q) {
  if (!q || typeof q !== "object" || q.code == null) return null;
  return {
    code: q.code,
    name: q.name,
    now: q.now,
    open: q.open,
    high: q.high,
    low: q.low,
    yesterday: q.prevClose, // 契约 prevClose → 既有字段 yesterday
    percent:
      q.pctChg == null
        ? null
        : q.pctChg / 100, // 契约 pctChg=已乘100的百分数（1.31 表示 +1.31%，见 src/shared/types.ts L111）→ 既有字段 percent 为小数口径（0.0131），app.js fmtPct 再 ×100 渲染
    volume: q.volume,
    amount: q.amount,
    source: q.source,
    sourceTime: q.sourceTime,
    ageMs: q.ageMs,
    degraded: !!q.degraded,
  };
}

/** 契约信封 → { ok, degraded, quotes, failed, ageMs, source } */
export function normalizeRealtimeQuotesPayload(body) {
  const quotes = Array.isArray(body && body.quotes)
    ? body.quotes.map(normalizeRealtimeQuote).filter(Boolean)
    : [];
  const failed = Array.isArray(body && body.failed) ? body.failed : [];
  const ageMs = quotes.reduce((m, q) => Math.max(m, Number(q.ageMs) || 0), 0);
  const sources = Array.from(new Set(quotes.map((q) => q.source).filter(Boolean)));
  return {
    ok: !(body && body.ok === false),
    degraded: !!(body && body.degraded),
    quotes,
    failed,
    ageMs,
    source: sources.length ? sources.join("+") : null,
  };
}

/**
 * 行情取数：优先 /api/realtime/quotes（§1 契约），失败/404 回退既有 /api/quotes。
 * fixture 注入（window.__RT_FIXTURES__.quotes）存在时直接消费，不发网络请求。
 */
export async function fetchRealtimeQuotes(codes, opts = {}) {
  const list = (codes || []).map(String).filter(Boolean);
  if (list.length === 0) {
    return { ok: true, degraded: false, quotes: [], failed: [], ageMs: 0, source: null, via: "none" };
  }
  const f = opts.fetchImpl || (typeof fetch !== "undefined" ? fetch : null);
  const fx =
    typeof window !== "undefined" && window.__RT_FIXTURES__ && window.__RT_FIXTURES__.quotes
      ? window.__RT_FIXTURES__.quotes
      : opts.fixture || null;
  if (fx) return { ...normalizeRealtimeQuotesPayload(fx), via: "fixture" };
  if (f) {
    try {
      const res = await f("/api/realtime/quotes?codes=" + encodeURIComponent(list.join(",")));
      if (res.ok) {
        const body = await res.json();
        return { ...normalizeRealtimeQuotesPayload(body), via: "realtime" };
      }
    } catch {
      /* 新端点不可用（后端未合并/网络故障）→ 回退既有端点 */
    }
  }
  if (f) {
    const res = await f("/api/quotes?codes=" + encodeURIComponent(list.join(",")));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const quotes = Array.isArray(body && body.quotes) ? body.quotes : [];
    return {
      ok: true,
      degraded: false,
      quotes,
      failed: [],
      ageMs: 0,
      source: quotes.map((q) => q && q.source).filter(Boolean)[0] || null,
      via: "legacy",
    };
  }
  throw new Error("fetch unavailable");
}

/* ---------- 刷新引擎（可注入时钟/定时器，node 可测） ---------- */

/**
 * createRefreshEngine({ tierMs, tick, fetchSession, now, setTimer, clearTimer, onStateChange, initialSession })
 * tick(): async () => ({ ok, degraded?, failedCount?, ageMs?, source? })
 * fetchSession(): async () => ({ session, ... })（非法 session 视为失败，沿用上一已知状态）
 */
export function createRefreshEngine(opts = {}) {
  const tierMs = Number(opts.tierMs) || DEFAULT_TIER_MS;
  const tick = opts.tick || (async () => ({ ok: true }));
  const fetchSession = opts.fetchSession || (async () => ({ session: "open" }));
  const onSessionError = opts.onSessionError || null; // session 失败观察回调（静默降级用；引擎自身不产生任何 error 级日志）
  const now = opts.now || (() => Date.now());
  const setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer || ((h) => clearTimeout(h));
  const onStateChange = opts.onStateChange || (() => {});
  const sessionPollMs = Number(opts.sessionPollMs) || SESSION_POLL_MS;

  // 可选定时器透视（测试用）：返回全部待触发定时器的毫秒档位；生产不传即空。
  const peekTimers = typeof opts.peekTimers === "function" ? opts.peekTimers : () => [];

  let enabled = opts.enabled !== false;
  let visible = opts.visible !== false;
  let stopped = true;
  let inflight = false;
  let sessionInflight = false;
  let dataTimer = null;
  let sessionTimer = null;
  let session = opts.initialSession || null; // { session, isTradingDay?, tz? } | null
  let sessionEverOk = false; // 是否收到过服务端 session（false=本地启发式兜底中）
  let sessionFailures = 0; // session 静默失败计数（网络失败+无效载荷；仅供 snapshot 观测）
  let lastSuccessAt = null;
  let lastResult = null;
  let tickCount = 0;

  function currentSessionName() {
    return session && typeof session.session === "string" ? session.session : null;
  }

  function snapshot() {
    const nowMs = now();
    return {
      tierMs,
      enabled,
      visible,
      stopped,
      inflight,
      session: session ? { ...session } : null,
      sessionEverOk,
      lastSuccessAt,
      lastResult: lastResult ? { ...lastResult } : null,
      stale: isStaleResult(lastResult, tierMs, nowMs, lastSuccessAt),
      intervalMs: dataIntervalMs(tierMs, currentSessionName()),
      tickCount,
      sessionFailures,
      pendingTimersMs: peekTimers(),
    };
  }

  function emit() {
    try {
      onStateChange(snapshot());
    } catch {
      /* 渲染层异常不反噬引擎 */
    }
  }

  function clearDataTimer() {
    if (dataTimer != null) {
      clearTimer(dataTimer);
      dataTimer = null;
    }
  }
  function clearSessionTimer() {
    if (sessionTimer != null) {
      clearTimer(sessionTimer);
      sessionTimer = null;
    }
  }
  function scheduleDataTick(ms) {
    clearDataTimer();
    if (!stopped && enabled && ms > 0) {
      dataTimer = setTimer(() => {
        dataTimer = null;
        void executeTick(false);
      }, ms);
    }
  }
  function scheduleNextDataTick() {
    scheduleDataTick(dataIntervalMs(tierMs, currentSessionName()));
  }

  /** session 轮询：失败沿用上一已知状态（不瘫），成功后按新时段重排数据轮询 */
  async function pollSession() {
    if (sessionInflight || stopped) return;
    sessionInflight = true;
    try {
      const resp = await fetchSession();
      if (resp && typeof resp.session === "string" && SESSION_NAMES.includes(resp.session)) {
        const prev = currentSessionName();
        session = resp;
        sessionEverOk = true;
        if (!inflight) scheduleNextDataTick();
        if (prev !== resp.session) emit();
        else emit();
      } else {
        // 无效载荷（缺 session/枚举外）：按失败处理，沿用上一已知状态
        sessionFailures += 1;
        if (onSessionError) {
          try {
            onSessionError({ reason: "invalid-payload", payload: resp });
          } catch {
            /* 观察者异常不反噬引擎 */
          }
        }
      }
    } catch (e) {
      /* session 接口失败：按上一已知状态继续，不瘫且静默（无 error 级日志） */
      sessionFailures += 1;
      if (onSessionError) {
        try {
          onSessionError({ reason: "network", error: e });
        } catch {
          /* 观察者异常不反噬引擎 */
        }
      }
    } finally {
      sessionInflight = false;
      if (!stopped) scheduleSessionPoll(sessionPollMs);
    }
  }

  function scheduleSessionPoll(ms) {
    clearSessionTimer();
    if (!stopped && ms > 0) {
      sessionTimer = setTimer(() => {
        sessionTimer = null;
        void pollSession();
      }, ms);
    }
  }

  /**
   * 执行一次数据 tick。force=true（手动刷新）绕过时段/可见性门禁；
   * in-flight 时一律防抖返回 false（不叠加）。
   */
  async function executeTick(force) {
    if (inflight) return false; // 防抖：请求 in-flight 时不叠加
    if (!force) {
      const gated =
        stopped || !enabled || !visible || dataIntervalMs(tierMs, currentSessionName()) <= 0;
      if (gated) {
        scheduleNextDataTick();
        return false;
      }
    }
    inflight = true;
    emit();
    let result;
    try {
      result = await tick();
    } catch (e) {
      result = { ok: false, reason: String((e && e.message) || e) };
    }
    inflight = false;
    tickCount += 1;
    const ok = !!(result && result.ok);
    const degraded = !!(result && result.degraded);
    const failedCount = (result && Number(result.failedCount)) || 0;
    lastResult = {
      ok,
      degraded,
      failedCount,
      ageMs: result && result.ageMs != null ? result.ageMs : null,
      source: result && result.source != null ? result.source : null,
      at: now(),
    };
    if (ok && !degraded && failedCount === 0) lastSuccessAt = now();
    emit();
    // 手动刷新即重置计时；停用/停止/隐藏/休市状态下不重排
    if (stopped || !enabled || !visible) {
      clearDataTimer();
    } else {
      scheduleNextDataTick();
    }
    return true;
  }

  return {
    snapshot,
    /** 数据定时器是否已排程（供测试断言，无需透视实现细节） */
    hasDataTimer() {
      return dataTimer != null;
    },
    /** session 轮询定时器是否已排程 */
    hasSessionTimer() {
      return sessionTimer != null;
    },
    async start() {
      if (!stopped) return snapshot();
      stopped = false;
      emit();
      await pollSession(); // 先取时段（失败也继续），再按档位排首个数据 tick
      scheduleNextDataTick();
      return snapshot();
    },
    stop() {
      stopped = true;
      clearDataTimer();
      clearSessionTimer();
      emit();
    },
    /** 手动刷新：点击即刷并重置计时；in-flight 防抖（返回 false 表示本次被忽略） */
    async manualRefresh() {
      if (inflight) return false;
      clearDataTimer();
      return executeTick(true);
    },
    /** 页面隐藏暂停 / 回前台立即刷一次 */
    setVisible(v) {
      const val = !!v;
      if (visible === val) {
        emit();
        return;
      }
      visible = val;
      if (!val) {
        clearDataTimer(); // 暂停（session 轮询一并暂停，回前台即补）
        clearSessionTimer();
        emit();
        return;
      }
      if (stopped || !enabled) {
        emit();
        return;
      }
      void pollSession();
      void executeTick(false); // 回前台立即刷一次（受时段门禁：休市则不刷）
    },
    setEnabled(v) {
      const val = !!v;
      if (enabled === val) {
        emit();
        return;
      }
      enabled = val;
      if (!val) {
        stopped = true;
        clearDataTimer();
        clearSessionTimer();
        emit();
      } else {
        void this.start();
      }
    },
  };
}

/* ---------- DOM 层（仅浏览器） ---------- */

function fmtClock(ms) {
  try {
    return new Date(Number(ms)).toLocaleTimeString("zh-CN", { hour12: false });
  } catch {
    return "--:--:--";
  }
}

function fixtureOverrides() {
  return typeof window !== "undefined" && window.__RT_FIXTURES__ ? window.__RT_FIXTURES__ : null;
}

async function defaultFetchSession() {
  const fx = fixtureOverrides();
  if (fx && fx.session) return fx.session;
  try {
    const res = await fetch("/api/realtime/session");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch {
    // /api/realtime/session 为契约上的可选端点：fe-only 部署态 404/网络失败属
    // 预期，静默降级（沿用上一已知状态/本地启发式，不瘫）。引擎层持续重试。
    // 注意：fetch 404 仍会在浏览器网络层留一条 error 级资源日志（页面 JS 无法
    // 抑制），verify:playwright 侧对此做窄过滤（见 scripts/verify-playwright.ts）。
    return null; // 无效载荷形态 → 引擎按失败处理：沿用上一已知状态
  }
}

function ensureBadge() {
  let badge = document.getElementById("rt-stale-badge");
  if (badge) return badge;
  badge = document.createElement("span");
  badge.id = "rt-stale-badge";
  badge.setAttribute("role", "status");
  badge.hidden = true;
  Object.assign(badge.style, {
    marginLeft: "8px",
    padding: "2px 10px",
    borderRadius: "10px",
    fontSize: "12px",
    fontWeight: "600",
    // board-themes-1：颜色走 tokens.css 语义变量（三主题下均可见：warn 系边界+淡底）
    border: "1px solid var(--warn)",
    color: "var(--warn)",
    background: "var(--up-dim)", // 特例：透明度纹理复用（warn 无 dim 变量）
    whiteSpace: "nowrap",
  });
  const host = document.querySelector("header.topbar") || document.body;
  host.appendChild(badge);
  return badge;
}

function ensureManualButton(selector) {
  let btn = selector ? document.querySelector(selector) : null;
  if (!btn) btn = document.getElementById("rt-manual-refresh");
  if (!btn) {
    btn = document.createElement("button");
    btn.id = "rt-manual-refresh";
    btn.textContent = "⟳ 手动刷新";
    btn.title = "立即刷新（请求 in-flight 时防抖不叠加）";
    const host = document.querySelector("header.topbar") || document.body;
    host.appendChild(btn);
  }
  return btn;
}

/**
 * #status-text 文案决策（纯函数，导出供单测锁定；renderState 每次 emit 调用）。
 * 所有权划分（RT-FE-3 首载覆盖竞态修复）：#status-text 归数据层（已更新/刷新失败，
 * 含 app.js init 首载 loadPositions 的写入）；闭市「暂停自动刷新」语义只进滞后角标
 * （休市中 · 已停自动刷新 · 最后更新 …），不抢 #status-text —— 否则 register 的
 * start() 在 closed 态 emit 会覆盖首载已写的「已更新」，首页等待谓词
 * /已更新|刷新失败/ 永不满足（merged main verify:playwright 两连挂根因）。
 * 返回 null = 不改动现状（保留页面既有文案）。
 */
export function statusCopyFor(s) {
  if (!s || s.inflight) return null; // in-flight：页面自写「刷新行情中…」，不抢
  if (s.lastResult && s.lastResult.ok === false) return "刷新失败";
  if (s.lastSuccessAt != null) return `已更新 ${fmtClock(s.lastSuccessAt)}`;
  return null; // 无数据状态（含 closed 首载未 tick）：保持页面现状，闭市文案由角标承载
}

function renderState(api) {
  const s = api.engine.snapshot();
  const st = s.session ? s.session.session : null;
  if (api.statusEl) {
    const el = document.querySelector(api.statusEl);
    const copy = statusCopyFor(s);
    if (el && copy != null) el.textContent = copy;
  }
  const badge = api.badge;
  if (!badge) return;
  if (st === "closed") {
    badge.hidden = false;
    badge.textContent =
      "休市中 · 已停自动刷新" + (s.lastSuccessAt != null ? ` · 最后更新 ${fmtClock(s.lastSuccessAt)}` : "");
    return;
  }
  const showStale = s.lastSuccessAt != null && s.stale;
  if (showStale) {
    const source = s.lastResult && s.lastResult.source ? s.lastResult.source : "数据源";
    badge.textContent = `数据可能滞后 · 最后更新 ${fmtClock(s.lastSuccessAt)} · 来源 ${source}`;
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
}

/**
 * 页面接入入口（单例）：同一页面重复 register 会被忽略。
 * opts: { id?, tier?, tick, manualButton?, statusEl?, initialSession?, autoStart? }
 */
export function register(opts = {}) {
  if (typeof window === "undefined" || typeof document === "undefined") return null; // node 导入安全
  if (window.__RT_REFRESH_SINGLETON__) {
    console.warn("[rt-refresh] 单例已注册，忽略重复 register");
    return window.__RT_REFRESH_SINGLETON__;
  }
  const path = (typeof location !== "undefined" && location.pathname) || "/";
  const id = opts.id || defaultIdForPath(path);
  const tierMs = Number(opts.tier) || TIER_MS[id] || tierForPath(path);
  const badge = ensureBadge();
  const btn = ensureManualButton(opts.manualButton);
  const statusSel = opts.statusEl || null;

  const api = {
    id,
    tierMs,
    badge,
    statusEl: statusSel, // renderState 内部按选择器现查（避免持有陈旧元素引用）
    engine: null,
  };

  const engine = createRefreshEngine({
    tierMs,
    tick: opts.tick || (async () => ({ ok: true })),
    fetchSession: opts.fetchSession || defaultFetchSession,
    initialSession: opts.initialSession !== undefined ? opts.initialSession : computeSession(Date.now()),
    onStateChange: () => renderState(api),
  });
  api.engine = engine;

  btn.addEventListener("click", () => {
    void engine.manualRefresh();
  });
  document.addEventListener("visibilitychange", () => {
    engine.setVisible(document.visibilityState === "visible");
  });

  window.__RT_REFRESH_SINGLETON__ = api;
  window.RtRefresh = {
    register,
    engine: () => (window.__RT_REFRESH_SINGLETON__ ? window.__RT_REFRESH_SINGLETON__.engine : null),
    snapshot: () => (window.__RT_REFRESH_SINGLETON__ && window.__RT_REFRESH_SINGLETON__.engine ? window.__RT_REFRESH_SINGLETON__.engine.snapshot() : null),
    manualRefresh: () =>
      window.__RT_REFRESH_SINGLETON__ ? window.__RT_REFRESH_SINGLETON__.engine.manualRefresh() : Promise.resolve(false),
  };
  if (opts.autoStart !== false) void engine.start();
  return api;
}
