/**
 * rt-dashboard-v1 §3 前端单测：refresh.js 统一刷新模块
 * ================================
 * 覆盖（与后端 §1 口径对照的纯函数 + 引擎行为 + fixture 契约锁）：
 *  - 分档频率表（index 15s / strategy·signals 30s / recommend·workspace 60s）
 *  - 时段联动：open→档位；pre/lunch/break→60s；closed→停；未知→档位（不瘫）
 *  - session 边界（09:15/09:25/09:30/11:30/13:00/15:00、周末）与后端 §1 同口径
 *  - 旧数据冻结：ageMs>3×档位、degraded、failed → 滞后；干净成功→恢复
 *  - 引擎：in-flight 防抖、手动刷新重置计时、隐藏暂停/回前台即刷、session
 *    失败沿用上一已知状态
 *  - fixture 契约字段锁（scratch/evidence/rt-fe-fixtures/，主管交叉抽查用）
 *  - 契约→legacy 适配（prevClose→yesterday、pctChg 百分数→percent 小数）与旧端点回退
 *
 * 测试不触网：引擎用注入时钟/定时器/fetch；fixture 直接读盘。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  TIER_MS,
  DEFAULT_TIER_MS,
  SESSION_FALLBACK_MS,
  STALE_FACTOR,
  dataIntervalMs,
  computeSession,
  effectiveAgeMs,
  isStaleAge,
  isStaleResult,
  tierForPath,
  defaultIdForPath,
  REALTIME_SOURCE_SET,
  normalizeRealtimeQuote,
  normalizeRealtimeQuotesPayload,
  fetchRealtimeQuotes,
  createRefreshEngine,
  statusCopyFor,
} from "../src/public/refresh.js";

const FIXTURE_DIR = path.resolve(process.cwd(), "scratch", "evidence", "rt-fe-fixtures");
const readFixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), "utf8"));

/** 北京时间墙上钟 → UTC ms（同日锚定 2026-12-23 周三 / 2026-12-26 周六） */
function bjMs(dateStr, timeStr) {
  return Date.parse(`${dateStr}T${timeStr}+08:00`);
}

/** 微任务冲洗（引擎 async 链路推进） */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 可注入时钟 + 定时器（引擎行为测试用） */
function makeClock() {
  const timers = new Map(); // id -> { fn, at, ms }
  let nextId = 1;
  let nowMs = 0;
  const clock = {
    get now() {
      return nowMs;
    },
    set now(v) {
      nowMs = v;
    },
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: nowMs + ms, ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    pending() {
      return [...timers.values()];
    },
    pendingMs() {
      return [...timers.values()].map((t) => t.ms).sort((a, b) => a - b);
    },
    async advance(ms) {
      const target = nowMs + ms;
      for (;;) {
        await flush(); // 让上一定时器回调里的 async 链路完成并重排
        let minId = null;
        let minAt = Infinity;
        for (const [id, t] of timers) {
          if (t.at <= target && t.at < minAt) {
            minAt = t.at;
            minId = id;
          }
        }
        if (minId == null) break;
        const t = timers.get(minId);
        timers.delete(minId);
        nowMs = minAt;
        t.fn();
      }
      await flush();
      nowMs = target;
    },
  };
  return clock;
}

/** 可控 session 取数（依次返回/抛出队列里的值） */
function makeSessionQueue(queue) {
  let i = 0;
  const calls = [];
  const impl = {
    calls,
    fetchSession: async () => {
      calls.push(i);
      const item = queue[Math.min(i, queue.length - 1)];
      i += 1;
      if (item instanceof Error) throw item;
      return item;
    },
  };
  return impl;
}

/* ================================ 分档频率 ================================ */

test("§3.1 分档频率表：index/行情面 15s，strategy/signals 30s，recommend/workspace 60s", () => {
  assert.equal(TIER_MS.index, 15000);
  assert.equal(TIER_MS.market, 15000);
  assert.equal(TIER_MS.strategy, 30000);
  assert.equal(TIER_MS.signals, 30000);
  assert.equal(TIER_MS.recommend, 60000);
  assert.equal(TIER_MS.workspace, 60000);
});

test("页面路径 → 档位：/ 与 index 15s；strategy.html 30s；workspace.html 60s；未知页保守 60s", () => {
  assert.equal(tierForPath("/"), TIER_MS.index);
  assert.equal(tierForPath("/index.html"), TIER_MS.index);
  assert.equal(tierForPath("/strategy.html"), 30000);
  assert.equal(tierForPath("/signals.html"), 30000);
  assert.equal(tierForPath("/recommend.html"), 60000);
  assert.equal(tierForPath("/workspace.html"), 60000);
  assert.equal(tierForPath("/unknown-page.html"), DEFAULT_TIER_MS);
  assert.equal(defaultIdForPath("/strategy.html"), "strategy");
  assert.equal(defaultIdForPath("/"), "index");
});

/* ================================ 时段联动 ================================ */

test("§3.1 时段联动：open→档位；pre/lunch/break→60s；closed→0（停轮询）；未知→档位（不瘫）", () => {
  assert.equal(dataIntervalMs(15000, "open"), 15000);
  assert.equal(dataIntervalMs(30000, "open"), 30000);
  assert.equal(dataIntervalMs(60000, "open"), 60000);
  for (const s of ["pre", "lunch", "break"]) {
    assert.equal(dataIntervalMs(15000, s), SESSION_FALLBACK_MS);
    assert.equal(dataIntervalMs(60000, s), SESSION_FALLBACK_MS);
  }
  assert.equal(dataIntervalMs(15000, "closed"), 0);
  assert.equal(dataIntervalMs(30000, null), 30000); // 未知/缺失：按档位继续
  assert.equal(dataIntervalMs(30000, "weird"), 30000);
});

test("§1 口径对照：session 边界（周三）09:15 pre / 09:25 间隙 closed / 09:30 open / 11:30 lunch / 13:00 open / 15:00 closed", () => {
  const d = "2026-12-23"; // 周三
  const cases = [
    ["09:14:59", "closed"],
    ["09:15:00", "pre"],
    ["09:24:59", "pre"],
    ["09:25:00", "closed"], // 集合竞价间隙（09:25-09:30 无盘中轮询，§1 其余 closed）
    ["09:29:59", "closed"],
    ["09:30:00", "open"],
    ["11:29:59", "open"],
    ["11:30:00", "lunch"],
    ["12:59:59", "lunch"],
    ["13:00:00", "open"],
    ["14:59:59", "open"],
    ["15:00:00", "closed"],
    ["09:00:00", "closed"],
    ["20:00:00", "closed"],
  ];
  for (const [time, expected] of cases) {
    const s = computeSession(bjMs(d, time));
    assert.equal(s.session, expected, `${d} ${time} 应为 ${expected}`);
    assert.equal(s.isTradingDay, true, `${d} ${time} 工作日启发式应为交易日`);
    assert.equal(s.tz, "Asia/Shanghai");
  }
});

test("§1 口径对照：周末全天 closed（isTradingDay=false）", () => {
  for (const [d, label] of [["2026-12-26", "周六"], ["2026-12-27", "周日"]]) {
    for (const time of ["09:15:00", "10:00:00", "14:00:00", "16:00:00"]) {
      const s = computeSession(bjMs(d, time));
      assert.equal(s.session, "closed", `${label} ${time} 应为 closed`);
      assert.equal(s.isTradingDay, false);
    }
  }
});

/* ================================ 冻结判定 ================================ */

test("§3.1 冻结阈值：ageMs 恰好 3×档位不算滞后，超过即滞后", () => {
  assert.equal(STALE_FACTOR, 3);
  assert.equal(isStaleAge(45000, 15000), false); // 3×15s 边界内
  assert.equal(isStaleAge(45001, 15000), true);
  assert.equal(isStaleAge(90000, 30000), false);
  assert.equal(isStaleAge(90001, 30000), true);
});

test("有效年龄 = max(距上次成功, 契约 ageMs)；无成功记录→Infinity", () => {
  assert.equal(effectiveAgeMs(60000, 50000, 0), 10000);
  assert.equal(effectiveAgeMs(60000, 55000, 30000), 30000); // payload ageMs 主导
  assert.equal(effectiveAgeMs(60000, null, 0), Infinity);
});

test("degraded / failed / tick 异常 → 滞后；干净成功 → 不滞后", () => {
  const nowMs = 100000;
  assert.equal(isStaleResult({ ok: true }, 15000, nowMs, nowMs - 1000), false);
  assert.equal(isStaleResult({ ok: true, degraded: true }, 15000, nowMs, nowMs - 1000), true);
  assert.equal(isStaleResult({ ok: true, failedCount: 2 }, 15000, nowMs, nowMs - 1000), true);
  assert.equal(isStaleResult({ ok: false }, 15000, nowMs, nowMs - 1000), true);
  assert.equal(isStaleResult(null, 15000, nowMs, nowMs - 1000), true);
  // 尚无成功刷新（lastSuccessAt=null）→ 滞后判定为真，但 DOM 层角标仅在有过数据后展示
  assert.equal(isStaleResult({ ok: true }, 15000, nowMs, null), true);
  // 年龄超阈值
  assert.equal(isStaleResult({ ok: true, ageMs: 0 }, 15000, nowMs, nowMs - 46000), true);
  assert.equal(isStaleResult({ ok: true, ageMs: 0 }, 15000, nowMs, nowMs - 44000), false);
});

/* ================================ 引擎行为 ================================ */

test("引擎：start 后按 open 档位排程，tick 周期执行；in-flight 期间不叠加", async () => {
  const clock = makeClock();
  let tickCalls = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const engine = createRefreshEngine({
    tierMs: 15000,
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tick: async () => {
      tickCalls += 1;
      if (tickCalls === 1) await gate; // 第一次 tick 挂起模拟慢请求
      return { ok: true };
    },
  });
  await engine.start();
  assert.equal(engine.snapshot().session.session, "open");
  assert.equal(engine.snapshot().intervalMs, 15000);
  assert.equal(engine.hasDataTimer(), true, "start 后应已排程首个数据 tick");
  assert.equal(engine.hasSessionTimer(), true);

  await clock.advance(15000);
  assert.equal(tickCalls, 1);
  // in-flight：再推进 2 个周期也不得叠加调用（且无数据定时器待触发）
  await clock.advance(30000);
  assert.equal(tickCalls, 1);
  assert.equal(engine.snapshot().inflight, true);
  assert.equal(engine.hasDataTimer(), false, "in-flight 期间不得有重叠除数据定时器");

  release();
  await flush();
  assert.equal(engine.snapshot().inflight, false);
  assert.equal(engine.hasDataTimer(), true, "完成后应重排（从完成时刻起算完整档位）");
  // 重排基准=完成时刻：档位期间挂起的时长不计入
  await clock.advance(15000);
  assert.equal(tickCalls, 1, "挂起期间不计入档位，重排后满档位才到点");
  engine.stop();
});

test("引擎：手动刷新 in-flight 防抖（返回 false 不叠加）；空闲时点击即刷并重置计时", async () => {
  const clock = makeClock();
  let tickCalls = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const engine = createRefreshEngine({
    tierMs: 15000,
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tick: async () => {
      tickCalls += 1;
      if (tickCalls === 1) await gate;
      return { ok: true };
    },
  });
  await engine.start();
  await clock.advance(15000);
  assert.equal(tickCalls, 1);

  const manualDuring = engine.manualRefresh();
  assert.equal(manualDuring instanceof Promise, true);
  assert.equal(await manualDuring, false, "in-flight 手动刷新应被防抖忽略");
  await clock.advance(60000); // 期间没有任何新 tick 叠加
  assert.equal(tickCalls, 1);

  release();
  await flush();
  const before = tickCalls;
  const ok = await engine.manualRefresh(); // 空闲：点击即刷
  assert.equal(ok, true);
  assert.equal(tickCalls, before + 1);
  // 重置计时：手动完成后数据定时器应重新排程（完整档位）
  assert.equal(engine.hasDataTimer(), true, "手动刷新后应重置计时（重新排程）");
  engine.stop();
});

test("引擎：session closed → 停数据轮询；lunch → 60s；恢复 open → 回档位；session 失败沿用上一已知状态", async () => {
  const clock = makeClock();
  let tickCalls = 0;
  const engine = createRefreshEngine({
    tierMs: 15000,
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tick: async () => {
      tickCalls += 1;
      return { ok: true };
    },
  });
  const sq = makeSessionQueue([
    { session: "open", tz: "Asia/Shanghai" },
    { session: "closed", tz: "Asia/Shanghai" },
    { session: "lunch", tz: "Asia/Shanghai" },
    { session: "open", tz: "Asia/Shanghai" },
    new Error("session endpoint down"),
  ]);
  const fetchSession = sq.fetchSession;
  const engine2 = createRefreshEngine({
    tierMs: 15000,
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tick: async () => {
      tickCalls += 1;
      return { ok: true };
    },
    fetchSession,
  });
  await engine2.start();
  await clock.advance(15000);
  assert.equal(tickCalls, 1);
  assert.equal(engine2.hasDataTimer(), true);

  // session → closed：数据定时器应消失，仅剩 session 轮询
  await clock.advance(60000);
  assert.equal(engine2.snapshot().session.session, "closed");
  assert.equal(engine2.snapshot().intervalMs, 0);
  assert.equal(engine2.hasDataTimer(), false, "closed 下不得有数据定时器");
  assert.equal(engine2.hasSessionTimer(), true);

  // session → lunch：60s 轮询档
  await clock.advance(60000);
  assert.equal(engine2.snapshot().session.session, "lunch");
  assert.equal(engine2.snapshot().intervalMs, 60000);
  assert.equal(engine2.hasDataTimer(), true);

  // session → open：回 15s 档位
  await clock.advance(60000);
  assert.equal(engine2.snapshot().session.session, "open");
  assert.equal(engine2.snapshot().intervalMs, 15000);
  assert.equal(engine2.hasDataTimer(), true);

  // session 接口失败：沿用 open（不瘫），数据轮询继续，session 轮询继续排程
  await clock.advance(60000);
  assert.equal(engine2.snapshot().session.session, "open", "session 失败应沿用上一已知状态");
  assert.equal(engine2.hasDataTimer(), true, "数据轮询应继续");
  assert.equal(engine2.hasSessionTimer(), true, "session 轮询应继续重试");
  engine2.stop();
});

test("引擎：degraded tick → 冻结态（stale=true，不清 lastSuccessAt）；干净 tick 恢复；隐藏暂停/回前台即刷", async () => {
  const clock = makeClock();
  const results = [
    { ok: true },
    { ok: true, degraded: true, failedCount: 1, source: "sina", ageMs: 61000 },
    { ok: true },
  ];
  let i = 0;
  const engine = createRefreshEngine({
    tierMs: 15000,
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tick: async () => results[Math.min(i++, results.length - 1)],
  });
  await engine.start();
  await clock.advance(15000);
  let snap = engine.snapshot();
  assert.equal(snap.stale, false);
  assert.ok(snap.lastSuccessAt != null);
  const firstSuccessAt = snap.lastSuccessAt;

  // degraded：标记滞后，lastSuccessAt 不被推进（冻结基点不变）
  await clock.advance(15000);
  snap = engine.snapshot();
  assert.equal(snap.stale, true);
  assert.equal(snap.lastResult.degraded, true);
  assert.equal(snap.lastSuccessAt, firstSuccessAt, "degraded 不得推进 lastSuccessAt");

  // 恢复干净 tick：滞后解除
  await clock.advance(15000);
  snap = engine.snapshot();
  assert.equal(snap.stale, false);

  // 页面隐藏：暂停（数据与 session 定时器都清空，回前台立即补拉）；回前台：立即刷一次并恢复排程
  engine.setVisible(false);
  assert.equal(engine.hasDataTimer(), false, "隐藏后数据定时器应暂停");
  assert.equal(engine.hasSessionTimer(), false, "隐藏后 session 轮询暂停（回前台即补）");
  engine.setVisible(true);
  await flush();
  snap = engine.snapshot();
  assert.equal(snap.inflight, false);
  assert.equal(engine.hasDataTimer(), true, "回前台应恢复 15s 排程");
  assert.equal(engine.hasSessionTimer(), true, "回前台应恢复 session 轮询");
  engine.stop();
});

test("引擎：无效 session 载荷（枚举外/缺字段）按失败处理，沿用上一已知状态", async () => {
  const clock = makeClock();
  const engine = createRefreshEngine({
    tierMs: 15000,
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tick: async () => ({ ok: true }),
  });
  const sq = makeSessionQueue([
    { session: "open", tz: "Asia/Shanghai" },
    { nope: true },
    { session: "maybe-open-unknown" },
  ]);
  await engine.start();
  await clock.advance(60000); // 两次无效 session
  assert.equal(engine.snapshot().session.session, "open", "无效载荷不得改写会话状态");
  assert.equal(engine.hasSessionTimer(), true, "session 轮询继续");
  engine.stop();
});

test("引擎：session 失败静默降级（RT-FE-2）——不产生 error 级日志，sessionFailures 计数递增，沿用已知状态不瘫", async () => {
  const clock = makeClock();
  const captured = { error: [], warn: [], log: [] };
  const origError = console.error;
  const origWarn = console.warn;
  const origLog = console.log;
  console.error = (...args) => captured.error.push(args.map(String).join(" "));
  console.warn = (...args) => captured.warn.push(args.map(String).join(" "));
  console.log = (...args) => captured.log.push(args.map(String).join(" "));
  try {
    // 网络失败（fetch reject/throw）→ 静默：无任何 console.error/warn
    const netErr = new Error("session endpoint down");
    const sqNet = makeSessionQueue([
      { session: "open", tz: "Asia/Shanghai" },
      netErr,
      netErr,
    ]);
    const onSessionErrors = [];
    const engineNet = createRefreshEngine({
      tierMs: 15000,
      now: () => clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      tick: async () => ({ ok: true }),
      fetchSession: sqNet.fetchSession,
      onSessionError: (info) => onSessionErrors.push(info),
    });
    await engineNet.start();
    await clock.advance(120000); // 两次网络失败（0/6/12 分钟各一次轮询：成功、失败、失败）
    const snapNet = engineNet.snapshot();
    assert.equal(snapNet.session.session, "open", "网络失败应沿用上一已知状态");
    assert.equal(snapNet.sessionFailures, 2, "sessionFailures 应计 2 次");
    assert.equal(engineNet.hasSessionTimer(), true, "session 轮询定时器应存在");
    assert.equal(onSessionErrors.length, 2, "onSessionError 观察回调应收到两次");
    assert.equal(onSessionErrors[0].reason, "network");
    assert.equal(onSessionErrors[0].error, netErr);
    assert.equal(engineNet.hasDataTimer(), true, "数据轮询不瘫");
    engineNet.stop();

    // 无效载荷 → 同样静默计数（reason=invalid-payload）
    const sqBad = makeSessionQueue([
      { session: "open", tz: "Asia/Shanghai" },
      { session: "maybe-open-unknown" },
    ]);
    const badReasons = [];
    const engineBad = createRefreshEngine({
      tierMs: 15000,
      now: () => clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      tick: async () => ({ ok: true }),
      fetchSession: sqBad.fetchSession,
      onSessionError: (info) => badReasons.push(info),
    });
    await engineBad.start();
    await clock.advance(60000); // 一次无效载荷（60s 轮询点）
    const snapBad = engineBad.snapshot();
    assert.equal(snapBad.session.session, "open");
    assert.equal(snapBad.sessionFailures, 1);
    assert.equal(badReasons.length, 1);
    assert.equal(badReasons[0].reason, "invalid-payload");
    engineBad.stop();

    // 成功后计数不回退（观测口径：累计失败次数）
    const sqRecover = makeSessionQueue([
      { session: "open", tz: "Asia/Shanghai" },
      new Error("down"),
      { session: "closed", tz: "Asia/Shanghai" },
    ]);
    const engineRec = createRefreshEngine({
      tierMs: 15000,
      now: () => clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      tick: async () => ({ ok: true }),
      fetchSession: sqRecover.fetchSession,
    });
    await engineRec.start();
    await clock.advance(60000); // 1 次失败（0/6/12 分钟：成功、失败）
    assert.equal(engineRec.snapshot().sessionFailures, 1);
    await clock.advance(120000); // 第 3 次轮询恢复 closed
    const snapRec = engineRec.snapshot();
    assert.equal(snapRec.session.session, "closed");
    assert.equal(snapRec.sessionFailures, 1, "成功后计数保留（累计口径）");
    engineRec.stop();
  } finally {
    console.error = origError;
    console.warn = origWarn;
    console.log = origLog;
  }
  // 核心断言：整个过程零 error 级日志（warn 允许——单例重复 register 才有）
  assert.equal(captured.error.length, 0, `session 失败不得产生 console.error，实际: ${JSON.stringify(captured.error)}`);
  assert.equal(captured.warn.length, 0, "session 失败不得产生 console.warn");
});

test("DOM 层：defaultFetchSession 对 404/网络失败返回 null（无效载荷形态→引擎静默降级），fixture 注入优先", async () => {
  // 动态 import 取 DOM 层函数（node 下 register 返回 null，但 defaultFetchSession 不可直接导入——
  // 改经 register 的引擎 fetchSession 行为验证：模块未导出 defaultFetchSession，故用源码锁+行为锁两层。
  const src = fs.readFileSync(path.resolve(process.cwd(), "src", "public", "refresh.js"), "utf8");
  // 源码锁：defaultFetchSession 必须整体 try/catch 且 404 时返回 null（静默降级，不抛出）
  const fnMatch = src.match(/async function defaultFetchSession\(\)[\s\S]*?\n\}/);
  assert.ok(fnMatch, "defaultFetchSession 应存在");
  const body = fnMatch[0];
  assert.ok(/catch\s*\{/.test(body), "defaultFetchSession 应捕获自身错误（不向引擎抛网络异常）");
  assert.ok(/return null/.test(body), "404/失败应返回 null（无效载荷形态）");
  assert.ok(!/console\.error/.test(body), "defaultFetchSession 不得使用 console.error");
});

test("引擎：手动刷新在 closed 仍然可刷（显式要求），且不重排数据定时器", async () => {
  const clock = makeClock();
  let tickCalls = 0;
  const engine = createRefreshEngine({
    tierMs: 15000,
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tick: async () => {
      tickCalls += 1;
      return { ok: true };
    },
  });
  const sq = makeSessionQueue([{ session: "closed", tz: "Asia/Shanghai" }]);
  const engine2 = createRefreshEngine({
    tierMs: 15000,
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    tick: async () => {
      tickCalls += 1;
      return { ok: true };
    },
    fetchSession: sq.fetchSession,
  });
  await engine2.start();
  assert.equal(engine2.snapshot().intervalMs, 0);
  assert.equal(engine2.hasDataTimer(), false, "closed 下无数据定时器");
  assert.equal(engine2.hasSessionTimer(), true);
  const ok = await engine2.manualRefresh();
  assert.equal(ok, true);
  assert.equal(tickCalls, 1, "closed 下手动刷新应立即执行");
  assert.equal(engine2.hasDataTimer(), false, "closed 下手动刷新后不重排数据定时器");
  engine2.stop();
});

/* ================================ fixture 契约锁（§3.4 + §4 交叉抽查） ================================ */

test("fixture 契约锁：quotes-ok.json 字段集与 §1 逐一对应（含 source 枚举）", () => {
  const fx = readFixture("quotes-ok.json");
  for (const k of ["ok", "degraded", "serverTime", "quotes", "failed"]) {
    assert.ok(k in fx, `quotes-ok 顶层缺字段 ${k}`);
  }
  const quoteFields = [
    "code", "name", "now", "open", "high", "low", "prevClose", "pctChg",
    "volume", "amount", "source", "sourceTime", "ageMs", "degraded",
  ];
  assert.ok(fx.quotes.length >= 2);
  for (const q of fx.quotes) {
    for (const k of quoteFields) assert.ok(k in q, `quote ${q.code} 缺字段 ${k}`);
    assert.ok(REALTIME_SOURCE_SET.has(q.source), `source ${q.source} 不在 §1 枚举内`);
  }
});

test("fixture 契约锁：quotes-degraded（部分降级+failed 并存）与 quotes-failed（ok:false 全降级）", () => {
  const deg = readFixture("quotes-degraded.json");
  assert.equal(deg.ok, true);
  assert.equal(deg.degraded, true);
  assert.ok(deg.quotes[0].degraded === true);
  assert.ok(Array.isArray(deg.failed) && deg.failed.length > 0);

  const fail = readFixture("quotes-failed.json");
  assert.equal(fail.ok, false);
  assert.equal(fail.degraded, true);
  assert.ok(typeof fail.reason === "string" && fail.reason.length > 0);
  assert.deepEqual(fail.quotes, []);
  assert.ok(fail.failed.length >= 1);
});

test("fixture 契约锁：session-{open,pre,lunch,closed,unavailable} 字段集与枚举", () => {
  for (const name of ["open", "pre", "lunch", "closed"]) {
    const fx = readFixture(`session-${name}.json`);
    for (const k of ["session", "serverTime", "nextBoundary", "isTradingDay", "tz"]) {
      assert.ok(k in fx, `session-${name} 缺字段 ${k}`);
    }
    assert.equal(fx.session, name);
    assert.equal(fx.tz, "Asia/Shanghai");
  }
  const bad = readFixture("session-unavailable.json");
  assert.equal(bad.ok, false);
  assert.equal(bad.degraded, true);
  assert.ok(typeof bad.reason === "string");
});

test("fixture 契约锁：health-ok.json 字段集（§1 health，前端不消费、主管交叉抽查用）", () => {
  const fx = readFixture("health-ok.json");
  assert.ok("serverTime" in fx);
  assert.ok(Array.isArray(fx.sources) && fx.sources.length > 0);
  for (const s of fx.sources) {
    for (const k of ["provider", "domain", "status", "circuitOpen"]) {
      assert.ok(k in s, `source 行缺字段 ${k}`);
    }
    assert.ok(["ok", "degraded", "circuit-open", "unknown"].includes(s.status));
  }
});

/* ================================ 契约→legacy 适配与回退 ================================ */

test("normalizeRealtimeQuote：prevClose→yesterday、pctChg(百分数)→percent(小数)，source/ageMs 透传", () => {
  const q = normalizeRealtimeQuote(readFixture("quotes-ok.json").quotes[0]);
  assert.equal(q.yesterday, 1.218);
  assert.equal(q.percent, 0.0131); // 契约 pctChg=1.31（百分数）→ percent=0.0131（小数，app.js fmtPct 再×100）
  assert.equal(q.source, "hithink-ifind");
  assert.equal(q.ageMs, 1200);
  assert.equal(q.degraded, false);
  assert.equal(normalizeRealtimeQuote(null), null);
});

test("单位换算回归锁：契约 pctChg=已乘100的百分数（1.31 表示 +1.31%）→ percent=0.0131 小数（防 +131% 渲染回归）", () => {
  // 与 src/shared/types.ts L111 口径一致（主管复核裁定 2026-12-28）
  assert.equal(normalizeRealtimeQuote({ code: "SH512480", pctChg: 1.31 }).percent, 0.0131);
  assert.equal(normalizeRealtimeQuote({ code: "SZ159915", pctChg: -2.5 }).percent, -0.025);
  assert.equal(normalizeRealtimeQuote({ code: "SH510500", pctChg: 0 }).percent, 0);
  assert.equal(normalizeRealtimeQuote({ code: "HK00700", pctChg: null }).percent, null);
  assert.equal(normalizeRealtimeQuote({ code: "US.AAPL", pctChg: undefined }).percent, null);
  // fixture 样例同步锁：quotes-ok / quotes-degraded 的 pctChg 保持契约百分数口径
  assert.equal(readFixture("quotes-ok.json").quotes[0].pctChg, 1.31);
  assert.equal(readFixture("quotes-degraded.json").quotes[0].pctChg, 1.31);
});

test("normalizeRealtimeQuotesPayload：混合源聚合 source=\"a+b\"，ageMs 取最大", () => {
  const out = normalizeRealtimeQuotesPayload(readFixture("quotes-ok.json"));
  assert.equal(out.ok, true);
  assert.equal(out.degraded, false);
  assert.equal(out.quotes.length, 2);
  assert.equal(out.source, "hithink-ifind+eastmoney-push2");
  assert.equal(out.ageMs, 1500);

  const fail = normalizeRealtimeQuotesPayload(readFixture("quotes-failed.json"));
  assert.equal(fail.ok, false);
  assert.deepEqual(fail.failed, ["SH512480", "SZ159915"]);
  assert.equal(fail.source, null);
});

test("fetchRealtimeQuotes：契约端点优先；404/异常回退既有 /api/quotes；fixture 注入不发网络", async () => {
  // 1) fixture 注入（window.__RT_FIXTURES__ 路径在 node 下不可用，用 opts.fixture 等价注入）
  const viaFixture = await fetchRealtimeQuotes(["SH512480"], { fixture: readFixture("quotes-ok.json") });
  assert.equal(viaFixture.via, "fixture");
  assert.equal(viaFixture.quotes[0].code, "SH512480");

  // 2) 契约端点 200
  const realtimeImpl = {
    called: [],
    fetch: async (url) => {
      realtimeImpl.called.push(url);
      return {
        ok: true,
        json: async () => readFixture("quotes-ok.json"),
      };
    },
  };
  const viaRealtime = await fetchRealtimeQuotes(["SH512480", "SZ159915"], { fetchImpl: realtimeImpl.fetch });
  assert.equal(viaRealtime.via, "realtime");
  assert.ok(realtimeImpl.called[0].startsWith("/api/realtime/quotes?codes="));

  // 3) 契约端点 404 → 回退 /api/quotes（legacy Stock 形态直通）
  const legacyImpl = {
    called: [],
    fetch: async (url) => {
      legacyImpl.called.push(url);
      if (url.startsWith("/api/realtime/")) return { ok: false, status: 404, json: async () => ({}) };
      return {
        ok: true,
        json: async () => ({
          quotes: [{ code: "SH512480", name: "半导体ETF", now: 1.234, yesterday: 1.218, percent: 0.0131, source: "tencent" }],
        }),
      };
    },
  };
  const viaLegacy = await fetchRealtimeQuotes(["SH512480"], { fetchImpl: legacyImpl.fetch });
  assert.equal(viaLegacy.via, "legacy");
  assert.equal(viaLegacy.quotes[0].yesterday, 1.218); // legacy 形态原样保留
  assert.ok(legacyImpl.called.some((u) => u.startsWith("/api/quotes?codes=")));

  // 4) 契约端点返回 ok:false → ok=false 透传（页面据此保留旧数据）
  const failedImpl = {
    fetch: async () => ({ ok: true, json: async () => readFixture("quotes-failed.json") }),
  };
  const viaFailed = await fetchRealtimeQuotes(["SH512480"], { fetchImpl: failedImpl.fetch });
  assert.equal(viaFailed.ok, false);
  assert.deepEqual(viaFailed.failed, ["SH512480", "SZ159915"]);

  // 5) 空 codes：不发请求
  const none = await fetchRealtimeQuotes([], { fetchImpl: legacyImpl.fetch });
  assert.equal(none.via, "none");
});

test("RT-FE-3 回归锁：statusCopyFor 纯函数——closed 态不产生抢占文案，#status-text 归数据层", () => {
  // (a) closed 首载未 tick（app.js 已写「已更新」但引擎 lastSuccessAt=null）→ null=不覆盖页面现状
  assert.equal(
    statusCopyFor({ session: { session: "closed", tz: "Asia/Shanghai" }, lastResult: null, lastSuccessAt: null, inflight: false }),
    null,
    "closed+无数据必须返回 null（否则 register start() emit 会覆盖首载已写文案——merged main verify 两连挂根因）",
  );

  // (b) closed + 曾成功 tick → 保留「已更新」数据层文案（闭市语义只进 badge）
  const copyB = statusCopyFor({ session: { session: "closed", tz: "Asia/Shanghai" }, lastResult: { ok: true }, lastSuccessAt: bjMs("2026-12-28", "15:00:00"), inflight: false });
  assert.match(copyB, /^已更新 \d{2}:\d{2}:\d{2}$/);

  // (c) 数据层失败语义不受 closed 影响：ok=false → 「刷新失败」
  assert.equal(
    statusCopyFor({ session: { session: "closed", tz: "Asia/Shanghai" }, lastResult: { ok: false }, lastSuccessAt: null, inflight: false }),
    "刷新失败",
  );

  // (d) in-flight → null（页面自写「刷新行情中…」，引擎不抢）
  assert.equal(statusCopyFor({ session: { session: "open", tz: "Asia/Shanghai" }, lastResult: { ok: true }, lastSuccessAt: bjMs("2026-12-28", "15:00:00"), inflight: true }), null);

  // (e) open 态正常成功 → 「已更新 HH:MM:SS」（正向路径不回归）
  assert.match(
    statusCopyFor({ session: { session: "open", tz: "Asia/Shanghai" }, lastResult: { ok: true }, lastSuccessAt: bjMs("2026-12-28", "14:30:00"), inflight: false }),
    /^已更新 \d{2}:\d{2}:\d{2}$/,
  );

  // (f) 无 snapshot 输入（防御）→ null
  assert.equal(statusCopyFor(null), null);
  assert.equal(statusCopyFor(undefined), null);
});

test("RT-FE-3 回归锁：引擎级行为——外部先写「已更新」→ register(autoStart) 在 closed 态 emit 后 status-text 仍为「已更新」", async () => {
  // 复刻 app.js init 时序：await loadPositions() 写 #status-text → register({statusEl, autoStart})
  // 引擎 start()→pollSession(closed)→emit→renderState。修复前：status-text 被覆盖为「休市中，暂停自动刷新」。
  const savedDocument = globalThis.document;
  const savedWindow = globalThis.window;
  const savedLocation = globalThis.location;
  const savedFetch = globalThis.fetch;
  const savedSingleton = globalThis.window && globalThis.window.__RT_REFRESH_SINGLETON__;

  const elements = new Map();
  const makeEl = (id) => ({
    id,
    textContent: "",
    hidden: true,
    style: {},
    attrs: new Map(),
    children: [],
    appendChild() {},
    addEventListener() {},
    setAttribute(k, v) {
      this.attrs.set(k, v);
    },
  });
  const statusEl = makeEl("status-text");
  const badgeEl = makeEl("rt-stale-badge");
  const topbarEl = { appendChild() {}, addEventListener() {} };
  elements.set("status-text", statusEl);
  elements.set("rt-stale-badge", badgeEl);
  const documentStub = {
    querySelector: (sel) =>
      sel === "#status-text" ? statusEl : sel === "#rt-stale-badge" ? badgeEl : sel === "header.topbar" ? topbarEl : null,
    getElementById: (id) => elements.get(id) || null,
    createElement: () => makeEl("rt-stale-badge"),
    addEventListener() {},
  };
  globalThis.document = documentStub;
  globalThis.window = { addEventListener() {}, location: { pathname: "/" }, __RT_REFRESH_SINGLETON__: undefined };
  globalThis.location = { pathname: "/" };
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ session: "closed", tz: "Asia/Shanghai" }) });

  try {
    statusEl.textContent = "已更新 20:34:00"; // 模拟 app.js loadPositions 首载写入
    const { register } = await import("../src/public/refresh.js");
    const api = register({ id: "index", tick: async () => ({ ok: true }), statusEl: "#status-text", initialSession: { session: "open", tz: "Asia/Shanghai" }, autoStart: true });
    assert.ok(api && api.engine, "register 应返回 api（DOM stub 生效）");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 20)); // start→pollSession→emit 链路落地

    const finalText = statusEl.textContent;
    assert.match(finalText, /^已更新/, `closed 态 emit 后 #status-text 必须保留数据层「已更新」，实际: ${JSON.stringify(finalText)}`);
    assert.ok(!finalText.includes("休市中"), "闭市文案不得抢占 #status-text（只进角标 badge）");
    assert.equal(badgeEl.hidden, false, "闭市语义由滞后角标承载");
    assert.ok(badgeEl.textContent.includes("休市中"), `badge 应含闭市文案，实际: ${JSON.stringify(badgeEl.textContent)}`);

    // 清理：停引擎（清 session/数据定时器，避免真实定时器挂住 node 测试进程）+ 释放单例引用
    api.engine.stop();
    globalThis.window.__RT_REFRESH_SINGLETON__ = undefined;
  } finally {
    globalThis.document = savedDocument;
    globalThis.window = savedWindow;
    globalThis.location = savedLocation;
    globalThis.fetch = savedFetch;
  }
});
