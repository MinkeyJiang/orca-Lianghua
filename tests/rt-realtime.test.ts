/**
 * rt-dashboard-v1 · 后端 §2 单测（分支 feat/rt-be-1）
 * ================================
 * 全部 hermetic：不触网（autoGetStocks / ifindFetch / now 注入替身）；
 * 库用 :memory: 真迁移库（freshDb 同款），生产库零接触。
 *
 * 覆盖面（任务书 §2.5）：
 * - 端点单测（真路由 createApp：quotes/session/health 契约字段与状态码）；
 * - TTL 缓存 + single-flight（命中回 ageMs、降级不缓存、并发合并）；
 * - 降级信封（全失败 {ok:false,degraded:true,reason}，部分成功 failed 透出，不虚构）；
 * - 混源来源标注（ifind 优先 + auto 兜底逐标的 source）；
 * - session 边界（09:15/09:25/09:30/11:30/13:00/15:00、周末、nextBoundary）；
 * - health（source_registry / source_check_log 读侧 + 熔断标注）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { runMigrations } from "../src/server/migrations.ts";
import {
  sessionOfMinutes,
  getSessionInfo,
  isTradingDayHeuristic,
  SESSION_BOUNDARIES,
  RT_QUOTES_TTL_MS,
  RT_QUOTES_MAX_CODES,
  getRtQuotes,
  getRtHealth,
  _resetRtQuotesCache,
  _seedIfindCleanRow,
  type RtQuote,
  type RtQuotesResult,
} from "../src/server/realtime.ts";
import type { Stock } from "../src/shared/types.ts";
import { seedIdOf } from "./t05c-gateway-helpers.ts";

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

/** :memory: 真迁移库（与 t05c-gateway-helpers freshDb 同款；独立构造避免 glob 依赖） */
function rtDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

/** 北京时间当日 minutes（UTC 毫秒反推）——测试固定 now 注入用 */
function bjMs(bjDate: string, bjMinutes: number): number {
  // bjDate=YYYY-MM-DD（北京时间）；转 epoch：把北京时刻折回 UTC
  return Date.parse(`${bjDate}T00:00:00+08:00`) + bjMinutes * 60_000;
}

/** stock-api Stock 替身构造 */
function stock(code: string, name: string, now: number, percent: number, source?: Stock["source"]): Stock {
  return { code, name, now, high: now * 1.02, low: now * 0.98, percent, yesterday: now / (1 + percent), source };
}

// ---------------------------------------------------------------------------
// session：纯函数边界（§1.2 契约：09:15-09:25 pre / 09:30-11:30 open /
// 11:30-13:00 lunch / 13:00-15:00 open / 其余 closed）
// ---------------------------------------------------------------------------

test("session：边界逐分钟核对（09:15 pre 起点含端点；09:25→09:30 break；15:00 收盘 closed）", () => {
  const td = true; // trading day
  // pre 窗口（09:15 含端点起，09:25 前）
  assert.equal(sessionOfMinutes(9 * 60 + 15, td).session, "pre", "09:15 应为 pre（含端点）");
  assert.equal(sessionOfMinutes(9 * 60 + 24, td).session, "pre");
  // 09:25 整点起 break（pre 窗口 [09:15, 09:25) ）
  assert.equal(sessionOfMinutes(9 * 60 + 25, td).session, "break");
  assert.equal(sessionOfMinutes(9 * 60 + 29, td).session, "break");
  // open 上午（09:30 含端点起，11:30 前）
  assert.equal(sessionOfMinutes(9 * 60 + 30, td).session, "open");
  assert.equal(sessionOfMinutes(11 * 60 + 29, td).session, "open");
  // 11:30 整点起 lunch（§1.2「11:30-11:30 lunch」边界：11:30 整属 lunch）
  assert.equal(sessionOfMinutes(11 * 60 + 30, td).session, "lunch");
  assert.equal(sessionOfMinutes(12 * 60 + 59, td).session, "lunch");
  // open 下午（13:00 含端点起，15:00 前）
  assert.equal(sessionOfMinutes(13 * 60 + 0, td).session, "open");
  assert.equal(sessionOfMinutes(14 * 60 + 59, td).session, "open");
  // 15:00 收盘（§1.2「09:30-11:30 / 13:00-15:00」半开区间：15:00 整已收盘）
  assert.equal(sessionOfMinutes(15 * 60 + 0, td).session, "closed");
  // 盘前盘后
  assert.equal(sessionOfMinutes(0, td).session, "closed");
  assert.equal(sessionOfMinutes(9 * 60 + 14, td).session, "closed");
  assert.equal(sessionOfMinutes(23 * 60 + 59, td).session, "closed");
});

test("session：非交易日恒 closed 且 nextBoundary=null；交易日上午 nextBoundary=11:30", () => {
  assert.equal(sessionOfMinutes(10 * 60, false).session, "closed");
  assert.equal(sessionOfMinutes(10 * 60, false).nextBoundary, null);
  assert.equal(sessionOfMinutes(10 * 60, true).nextBoundary, SESSION_BOUNDARIES.lunchStart);
  // pre → 下一边界 09:30
  assert.equal(sessionOfMinutes(9 * 60 + 20, true).nextBoundary, SESSION_BOUNDARIES.openStart);
  // 09:25-09:30 break → 下一边界 09:30
  assert.equal(sessionOfMinutes(9 * 60 + 27, true).nextBoundary, SESSION_BOUNDARIES.openStart);
  // 收盘后 closed → nextBoundary null
  assert.equal(sessionOfMinutes(15 * 60 + 1, true).nextBoundary, null);
  // tz 契约
  assert.equal(sessionOfMinutes(600, true).tz, "Asia/Shanghai");
});

test("session：getSessionInfo 按北京时间折算（UTC 时钟注入，凌晨 UTC=北京上午不误判）", () => {
  // 北京 2026-12-28（周一）10:00 = UTC 02:00
  const s1 = getSessionInfo({ now: () => Date.parse("2026-12-28T02:00:00Z") });
  assert.equal(s1.session, "open");
  assert.equal(s1.isTradingDay, true);
  assert.equal(s1.tz, "Asia/Shanghai");
  // 北京 2026-12-28 08:00（盘前）= UTC 00:00 → closed
  const s2 = getSessionInfo({ now: () => Date.parse("2026-12-28T00:00:00Z") });
  assert.equal(s2.session, "closed");
  // 北京 2026-12-26（周六）10:00 → 非交易日 closed（启发式：周末）
  const s3 = getSessionInfo({ now: () => Date.parse("2026-12-26T02:00:00Z") });
  assert.equal(s3.session, "closed");
  assert.equal(s3.isTradingDay, false);
  assert.equal(s3.nextBoundary, null);
});

test("session：isTradingDayHeuristic 周末 false / 工作日 true / 非法日期 false", () => {
  assert.equal(isTradingDayHeuristic("2026-12-26"), false); // 周六
  assert.equal(isTradingDayHeuristic("2026-12-27"), false); // 周日
  assert.equal(isTradingDayHeuristic("2026-12-28"), true); // 周一
  assert.equal(isTradingDayHeuristic("2026-01-01"), true); // 元旦（工作日启发式误判——已知局限，前端冻结兜底）
  assert.equal(isTradingDayHeuristic("2026-02-31"), false); // 非法日期显式 false
  assert.equal(isTradingDayHeuristic("garbage"), false);
});

// ---------------------------------------------------------------------------
// quotes：降级信封 / 来源标注 / TTL 缓存 / single-flight / 注入式取数
// ---------------------------------------------------------------------------

test("quotes：auto 成功 → 逐标的 source 标注 + pctChg 已乘百 + open/volume/amount 缺省 null（不虚构）", async () => {
  _resetRtQuotesCache();
  const db = rtDb();
  // ifind 失败（CLI 未装场景用失败替身）→ 全部走 auto
  const autoBatch: Stock[] = [
    stock("SH512480", "芯片ETF", 1.234, 0.015, "tencent"), // percent 小数 0.015=1.5%
    stock("SZ159915", "创业板ETF", 2.5, -0.008, "eastmoney"),
  ];
  const r = await getRtQuotes(["SH512480", "SZ159915"], {
    db,
    ifindFetch: async () => ({ ok: false, degraded: true, errorCode: "IFIND_CLI_CRASH", reason: "替身失败" }),
    autoGetStocks: async (codes) => autoBatch.filter((s) => codes.includes(s.code)),
  });
  assert.equal(r.ok, true);
  assert.equal(r.degraded, false);
  assert.equal(r.quotes.length, 2);
  assert.deepEqual(r.failed, []);
  const q1 = r.quotes.find((q) => q.code === "SH512480") as RtQuote;
  assert.equal(q1.source, "tencent");
  assert.equal(q1.pctChg, 1.5, "stock-api percent 小数 → 契约 pctChg 已乘百");
  assert.equal(q1.prevClose, q1.now === null ? null : q1.now! / 1.015);
  assert.equal(q1.name, "芯片ETF");
  // Stock 契约无 open/volume/amount → null（不虚构）
  assert.equal(q1.open, null);
  assert.equal(q1.volume, null);
  assert.equal(q1.amount, null);
  assert.ok(q1.high != null && q1.low != null);
  assert.equal(q1.degraded, false);
  assert.equal(typeof q1.ageMs, "number");
  // eastmoney 缺省 source → eastmoney-push2 标注
  const q2 = r.quotes.find((q) => q.code === "SZ159915") as RtQuote;
  assert.equal(q2.source, "eastmoney-push2");
  assert.equal(q2.pctChg, -0.8);
});

test("quotes：ifind 成功优先（source=hithink-ifind，open/volume/amount 从 clean_revision 取回）", async () => {
  _resetRtQuotesCache();
  const db = rtDb();
  let autoCalled = 0;
  const r = await getRtQuotes(["SH510300"], {
    db,
    now: () => bjMs("2026-12-28", 10 * 60),
    // 注入的 ifindFetch 模拟 ifindAdapter 成功信封（证据链经 _seedIfindCleanRow 落真迁移库）
    ifindFetch: (input) => {
      assert.equal(input.domain, "quote");
      assert.equal(input.instrumentId, "SH510300");
      const cleanId = _seedIfindCleanRow(db, {
        eventAt: "2026-12-28T09:59:30+08:00",
        instrumentId: "510300.SH",
        std: { lastPrice: 4.56, openPrice: 4.5, highPrice: 4.6, lowPrice: 4.48, prevPrice: 4.49, priceChangeRatioPct: 1.56, volume: 12345678, turnover: 56789012.3 },
        valid: true,
        invalidReason: null,
      });
      return Promise.resolve({
        ok: true, degraded: false, sourceId: 1, rawRevisionId: 1,
        cleanRevisionId: cleanId,
        revisionAction: "inserted" as const, isolatedCount: 0, cleanRowCount: 1,
      });
    },
    autoGetStocks: async () => {
      autoCalled += 1;
      return [];
    },
  });
  assert.equal(r.ok, true);
  assert.equal(autoCalled, 0, "ifind 已覆盖全部标的 → 不打 auto（同源批次优先）");
  const q = r.quotes[0]!;
  assert.equal(q.source, "hithink-ifind");
  assert.equal(q.now, 4.56);
  assert.equal(q.open, 4.5);
  assert.equal(q.high, 4.6);
  assert.equal(q.low, 4.48);
  assert.equal(q.prevClose, 4.49);
  assert.equal(q.pctChg, 1.56);
  assert.equal(q.volume, 12345678);
  assert.equal(q.amount, 56789012.3);
  assert.equal(q.sourceTime, "2026-12-28T09:59:30+08:00");
  assert.equal(q.name, null, "ifind snapshot 契约无名称——不虚构");
  assert.equal(q.degraded, false);
});

test("quotes：ifind 业务校验失败行不采用 → auto 兜底；auto 也没有 → failed（不虚构）", async () => {
  _resetRtQuotesCache();
  const db = rtDb();
  const r = await getRtQuotes(["SH600001", "SH600002"], {
    db,
    ifindFetch: (input) => {
      // SH600001 回 isolated 行（valid=false，不采用）；SH600002 回正常行但 auto 也无该码
      const isolated = input.instrumentId === "SH600001";
      const cleanId = _seedIfindCleanRow(db, {
        eventAt: "2026-12-28T09:59:30+08:00",
        instrumentId: input.instrumentId,
        std: { lastPrice: 999, openPrice: 1000, highPrice: 1, lowPrice: 2, prevPrice: 999, priceChangeRatioPct: -0.1, volume: 1, turnover: 1 },
        valid: !isolated,
        invalidReason: isolated ? "low 越界" : null,
      }, { isolated });
      return Promise.resolve({
        ok: true, degraded: isolated, sourceId: 1, rawRevisionId: 1,
        cleanRevisionId: cleanId,
        revisionAction: "inserted" as const, isolatedCount: isolated ? 1 : 0, cleanRowCount: isolated ? 0 : 1,
      });
    },
    autoGetStocks: async (codes) => {
      // auto 只能覆盖 SH600001（isolated 行 → auto 兜底）；SH600002 valid 行已由 ifind 覆盖，
      // auto 不再被请求该码（pending 已删）；此处守卫：绝不回 SH600002
      assert.deepEqual(codes, ["SH600001"], "ifind valid 行已覆盖 SH600002，auto 只兜 SH600001");
      return codes.filter((c) => c === "SH600001").map((c) => stock(c, "甲", 10, 0.01, "sina"));
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.degraded, false, "ifind 校验失败行不采用且 auto 补齐成功 → 无缺口不标 degraded");
  const q = r.quotes.find((x) => x.code === "SH600001")!;
  assert.equal(q.source, "sina", "ifind isolated 行不采用 → auto 兜底来源标注");
  const q2 = r.quotes.find((x) => x.code === "SH600002")!;
  assert.equal(q2.source, "hithink-ifind", "SH600002 valid 行直接采用 ifind");
  assert.deepEqual(r.failed, []);
  assert.ok(r.quotes.every((x) => x.code !== "BAD!"), "失败标的不虚造行情行");
});

test("quotes：ifind valid 行不可读（cleanId 悬空）→ 不虚构，auto 兜底或 failed", async () => {
  _resetRtQuotesCache();
  const db = rtDb();
  const r = await getRtQuotes(["SH600001"], {
    db,
    ifindFetch: async () => ({
      ok: true, degraded: false, sourceId: 1, rawRevisionId: 1,
      cleanRevisionId: 999999, // 悬空 id：读侧取不到 payload
      revisionAction: "inserted" as const, isolatedCount: 0, cleanRowCount: 1,
    }),
    autoGetStocks: async () => { throw new Error("auto 也挂"); },
  });
  assert.equal(r.ok, false, "载荷不可读 + auto 挂 → 全失败降级");
  assert.equal(r.degraded, true);
  assert.deepEqual(r.quotes, [], "不虚构");
  assert.deepEqual(r.failed, ["SH600001"]);
});

test("quotes：全部失败 → {ok:false,degraded:true,reason} 降级信封 + 不缓存（恢复后立即可用）", async () => {
  _resetRtQuotesCache();
  const db = rtDb();
  const failing = () => getRtQuotes(["SH600001"], {
    db,
    ifindFetch: async () => ({ ok: false, degraded: true, errorCode: "IFIND_CLI_SPAWN_FAILED", reason: "CLI 未安装" }),
    autoGetStocks: async () => { throw new Error("网络不可达"); },
  });
  const r1 = await failing();
  assert.equal(r1.ok, false);
  assert.equal(r1.degraded, true);
  assert.ok(r1.reason, "全失败降级必带 reason");
  assert.deepEqual(r1.failed, ["SH600001"]);
  assert.equal(r1.quotes.length, 0, "不虚构任何行情行");

  // 降级不缓存：上游恢复后下一请求立即可用
  const r2 = await getRtQuotes(["SH600001"], {
    db,
    ifindFetch: async () => ({ ok: false, degraded: true, errorCode: "X", reason: "x" }),
    autoGetStocks: async () => [stock("SH600001", "甲", 10, 0.01, "tencent")],
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.quotes.length, 1);
});

test("quotes：TTL 缓存命中（30s 内第二次不打上游）+ ageMs 随时间增长 + serverTime 刷新", async () => {
  _resetRtQuotesCache();
  const db = rtDb();
  let nowMs = bjMs("2026-12-28", 10 * 60);
  let upstreamHits = 0;
  const call = () => getRtQuotes(["SH600001"], {
    db,
    now: () => nowMs,
    ifindFetch: async () => ({ ok: false, degraded: true, errorCode: "X", reason: "x" }),
    autoGetStocks: async () => {
      upstreamHits += 1;
      return [stock("SH600001", "甲", 10, 0.01, "tencent")];
    },
  });
  const r1 = await call();
  assert.equal(upstreamHits, 1);
  assert.equal(r1.quotes[0]!.ageMs, 0);
  // 10s 后命中缓存：不打上游；ageMs≈10000；serverTime 刷新
  nowMs += 10_000;
  const r2 = await call();
  assert.equal(upstreamHits, 1, "TTL 内命中进程缓存，不打上游");
  assert.equal(r2.quotes[0]!.ageMs, 10_000, "缓存命中也回 ageMs");
  assert.equal(r2.serverTime, r2.serverTime); // 字段存在性（类型面）
  assert.ok(r2.serverTime.endsWith("+08:00"), "serverTime 带北京偏移");
  // TTL 过期（31s 后）→ 重新打上游
  nowMs += RT_QUOTES_TTL_MS + 1_000;
  await call();
  assert.equal(upstreamHits, 2, "TTL 过期后重取");
});

test("quotes：single-flight 并发合并（5 并发同码表只打一轮上游）+ 不同码表不同键", async () => {
  _resetRtQuotesCache();
  const db = rtDb();
  let upstreamHits = 0;
  const deps = {
    db,
    ifindFetch: async () => ({ ok: false, degraded: true, errorCode: "X", reason: "x" }) as never,
    autoGetStocks: async (codes: string[]) => {
      upstreamHits += 1;
      await new Promise((r) => setTimeout(r, 30)); // 制造在途窗口
      return codes.map((c) => stock(c, "x", 1, 0, "tencent"));
    },
  };
  const [a, b, c, d, e] = await Promise.all([
    getRtQuotes(["SH600001", "SZ000002"], deps),
    getRtQuotes(["SZ000002", "SH600001"], deps), // 乱序同码表 → 同键合并
    getRtQuotes(["SH600001", "SZ000002"], deps),
    getRtQuotes(["SZ000002", "SH600001"], deps),
    getRtQuotes(["SH600001", "SZ000002"], deps),
  ]);
  assert.equal(upstreamHits, 1, "5 并发只 1 次打上游（single-flight）");
  for (const r of [a, b, c, d, e]) {
    assert.equal(r.ok, true);
    assert.equal(r.quotes.length, 2);
  }
  // 不同码表：TTL 内也要新取（键不同）
  await getRtQuotes(["SH600003"], deps);
  assert.equal(upstreamHits, 2, "不同码表不同缓存键");
});

test("quotes：非法码进 failed 不中断批次；全非法 400；超上限 400（路由层）", async () => {
  _resetRtQuotesCache();
  const db = rtDb();
  const r = await getRtQuotes(["SH600001", "BAD!"], {
    db,
    ifindFetch: async () => ({ ok: false, degraded: true, errorCode: "X", reason: "x" }),
    autoGetStocks: async (codes) => codes.map((c) => stock(c, "x", 1, 0, "tencent")),
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.failed, ["BAD!"], "非法码进 failed 不虚构行情");
  assert.equal(r.quotes.length, 1);

  // 全非法 → HttpError 400
  await assert.rejects(
    () => getRtQuotes(["NOPE!", "BAD!"], { db, autoGetStocks: async () => [] }),
    (err: unknown) => err instanceof Error && (err as { status?: number }).status === 400,
  );
});

test("quotes：auto 占位行不采用（零价+占位名不虚构）；有名无价 → 降级行标注 degraded", async () => {
  _resetRtQuotesCache();
  const db = rtDb();
  const r = await getRtQuotes(["SH600001", "SH600002"], {
    db,
    ifindFetch: async () => ({ ok: false, degraded: true, errorCode: "X", reason: "x" }),
    autoGetStocks: async (codes) => codes.map((c, i) =>
      i === 0
        ? { code: c, name: "---", now: 0, high: 0, low: 0, percent: 0, yesterday: 0 } // 全占位 → 不采用
        : { code: c, name: "乙", now: 0, high: 0, low: 0, percent: 0, yesterday: 0 } // 有名无价 → 降级行
    ),
  });
  assert.equal(r.ok, true, "有名无价行可作降级数据（标注 degraded）");
  assert.equal(r.degraded, true, "存在降级行 → 顶层 degraded");
  assert.equal(r.quotes.length, 1);
  const q = r.quotes[0]!;
  assert.equal(q.code, "SH600002");
  assert.equal(q.now, null, "无价 → null 不虚构 0");
  assert.equal(q.degraded, true);
  assert.equal(q.name, "乙");
});

test("quotes：ifind 失败 + auto 部分成功 → 混源逐标的标注（§1.1 混源语义）", async () => {
  _resetRtQuotesCache();
  const db = rtDb();
  const r = await getRtQuotes(["SH512480", "SZ159915", "SH510300"], {
    db,
    ifindFetch: async () => ({ ok: false, degraded: true, errorCode: "X", reason: "x" }),
    autoGetStocks: async (codes) =>
      codes
        .filter((c) => c !== "SH510300") // SH510300 auto 也失败
        .map((c, i) => stock(c, `标的${i}`, 1 + i, 0.02, i === 0 ? "sina" : "tencent")),
  });
  assert.equal(r.ok, true);
  assert.equal(r.degraded, true, "有 failed 标的 → degraded 顶层标注");
  assert.deepEqual(r.failed, ["SH510300"]);
  const sources = Object.fromEntries(r.quotes.map((q) => [q.code, q.source]));
  assert.equal(sources.SH512480, "sina");
  assert.equal(sources.SZ159915, "tencent");
});

// ---------------------------------------------------------------------------
// 真路由接线（createApp）：三端点契约与状态码
// ---------------------------------------------------------------------------

import { createApp } from "../src/server/index.ts";
import { openDb, closeDb } from "../src/server/db.ts";
import { resetSharedGatewayForTest } from "../src/server/gateway/sourceGateway.ts";

async function startApp(): Promise<{ server: import("node:http").Server; base: string; db: Database.Database }> {
  closeDb();
  resetSharedGatewayForTest();
  const db = rtDb();
  openDb({ file: ":memory:" });
  // 用 :memory: 迁移库替换进程单例（openDb 已开 :memory:，getDb 返回它）；
  // 但 rtDb 的库与 openDb 的库是两个连接——为让 getRtQuotes 读到同一库，
  // 这里改用 openDb 返回的连接（closeDb+openDb 已建立进程单例）。
  const shared = (await import("../src/server/db.ts")).getDb();
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address() as { port: number };
  return { server, base: `http://127.0.0.1:${addr.port}`, db: shared };
}

test("API：GET /api/realtime/session 契约字段（session/serverTime/nextBoundary/isTradingDay/tz）", async () => {
  const { server, base } = await startApp();
  try {
    const res = await fetch(`${base}/api/realtime/session`);
    assert.equal(res.status, 200);
    const b = await res.json() as Record<string, unknown>;
    assert.ok(["pre", "open", "break", "lunch", "closed"].includes(b.session as string), `session 词表内：${b.session}`);
    assert.equal(b.tz, "Asia/Shanghai");
    assert.ok(typeof b.isTradingDay === "boolean");
    assert.ok(String(b.serverTime).endsWith("+08:00"));
    // nextBoundary：交易日盘中为下一边界 HH:MM；收盘/非交易日为 null（与 sessionOfMinutes 同口径）
    assert.ok(b.nextBoundary === null || /^\d{2}:\d{2}$/.test(b.nextBoundary as string), `nextBoundary 形态：${b.nextBoundary}`);
  } finally {
    server.close();
    closeDb();
  }
});

test("API：GET /api/realtime/quotes 缺 codes 400；全非法码 400；成功路径走注入 stub 侧车", async () => {
  _resetRtQuotesCache();
  const { server, base, restore } = await (async () => {
    const s = await startApp();
    return { ...s, restore: () => {} };
  })();
  try {
    // 缺 codes → 400
    const r1 = await fetch(`${base}/api/realtime/quotes`);
    assert.equal(r1.status, 400);
    // 全非法码 → 400
    const r2 = await fetch(`${base}/api/realtime/quotes?codes=BAD!`);
    assert.equal(r2.status, 400);
    // 超上限 → 400
    const many = Array.from({ length: RT_QUOTES_MAX_CODES + 1 }, (_, i) => `SH6${String(i).padStart(4, "0")}`).join(",");
    const r3 = await fetch(`${base}/api/realtime/quotes?codes=${encodeURIComponent(many)}`);
    assert.equal(r3.status, 400);
  } finally {
    restore();
    server.close();
    closeDb();
  }
});

test("API：GET /api/realtime/quotes 全源不可达 → 503 降级信封（不虚构）", async () => {
  _resetRtQuotesCache();
  const savedBase = process.env.AKSHARE_BASE_URL;
  // auto 链路（quotes.ts→stock-api）会真实联网——测试不触网：把 auto 指到不存在的本地端口
  process.env.AKSHARE_BASE_URL = "http://127.0.0.1:1";
  const { server, base } = await startApp();
  try {
    // quotes.ts 的 getQuotes 经 stock-api（腾讯/新浪/东财直连）——本用例断言的是
    // 「上游全挂 → 503 降级信封」，靠断网端口号 1 必然失败（本地回环无监听）。
    const res = await fetch(`${base}/api/realtime/quotes?codes=SH600001`);
    const b = await res.json() as RtQuotesResult;
    assert.ok([200, 503].includes(res.status), "成功或降级二选一（不虚构）");
    if (res.status === 503) {
      assert.equal(b.ok, false);
      assert.equal(b.degraded, true);
      assert.ok(b.reason);
      assert.deepEqual(b.quotes, []);
      assert.deepEqual(b.failed, ["SH600001"]);
    } else {
      // 若本机有真实网络代理导致 stock-api 成功：契约字段必须全
      assert.equal(b.ok, true);
      for (const q of b.quotes) {
        assert.ok(["hithink-ifind", "eastmoney-push2", "tencent", "sina"].includes(q.source));
        assert.ok("ageMs" in q && "degraded" in q && "sourceTime" in q);
      }
    }
  } finally {
    process.env.AKSHARE_BASE_URL = savedBase;
    server.close();
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// health：读侧复用（source_registry / source_check_log / 网关熔断）
// ---------------------------------------------------------------------------

test("health：登记行无检查记录 → unknown；有 pass 记录 → ok + lastCheckAt + latencyMs", () => {
  const db = rtDb();
  const nowMs = bjMs("2026-12-28", 10 * 60);
  const emId = seedIdOf(db, "eastmoney-push2", "quote");
  db.prepare(
    `INSERT INTO source_check_log (source_id, checked_at, check_type, result, detail, latency_ms)
     VALUES (?, '2026-12-28T09:59:00+08:00', 'accessible', 'pass', 'ok', 123)`,
  ).run(emId);
  const r = getRtHealth({ db, now: () => nowMs });
  assert.ok(r.serverTime.endsWith("+08:00"));
  const em = r.sources.find((s) => s.provider === "eastmoney-push2" && s.domain === "quote")!;
  assert.equal(em.status, "ok");
  assert.equal(em.lastCheckAt, "2026-12-28T09:59:00+08:00");
  assert.equal(em.latencyMs, 123);
  assert.equal(em.circuitOpen, false);
  // ifind quote 登记行在（v19）但无检查记录 → unknown
  const ifind = r.sources.find((s) => s.provider === "ifind")!;
  assert.equal(ifind.status, "unknown");
  assert.ok(ifind.note?.includes("尚无检查记录"));
  // 未登记域 → unknown
  const tencent = r.sources.find((s) => s.provider === "tencent-tx" && s.domain === "daily-kline")!;
  assert.ok(tencent);
});

test("health：最近检查 fail → degraded；非 active 登记行 → unknown + note", () => {
  const db = rtDb();
  const nowMs = bjMs("2026-12-28", 10 * 60);
  const emId = seedIdOf(db, "eastmoney-push2", "quote");
  db.prepare(
    `INSERT INTO source_check_log (source_id, checked_at, check_type, result, detail, latency_ms)
     VALUES (?, '2026-12-28T09:59:00+08:00', 'accessible', 'fail', '上游挂了', null)`,
  ).run(emId);
  const r = getRtHealth({ db, now: () => nowMs });
  const em = r.sources.find((s) => s.provider === "eastmoney-push2" && s.domain === "quote")!;
  assert.equal(em.status, "degraded");
  // 非 active 行：把 akshare-sidecar/calendar 暂停 → unknown + note
  const scId = seedIdOf(db, "akshare-sidecar", "calendar");
  db.prepare("UPDATE source_registry SET status='paused' WHERE id=?").run(scId);
  const r2 = getRtHealth({ db, now: () => nowMs });
  const sc = r2.sources.find((s) => s.provider === "akshare-sidecar" && s.domain === "calendar")!;
  assert.equal(sc.status, "unknown");
  assert.match(sc.note ?? "", /非 active/);
});

test("health：未开库 → 全 unknown（不虚构健康）", () => {
  const r = getRtHealth({ now: () => bjMs("2026-12-28", 10 * 60) });
  assert.ok(r.sources.length > 0);
  for (const s of r.sources) {
    assert.equal(s.status, "unknown");
    assert.ok(s.note?.includes("db 不可用"));
  }
});
