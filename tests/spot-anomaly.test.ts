/**
 * 批2e：N3 实时涨幅排行（spot.ts + akshare.ts fetchSpot）+ N4 异动监测（anomaly.ts）
 * 单测：合成快照序列，不联网（fetchSpot 注入替身 / 纯函数判定）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeSpotItems,
  httpFetchSpot,
  akshareBaseUrl,
} from "../src/server/akshare.ts";
import {
  getSpotRank,
  getSpotSnapshot,
  parseSpotLimit,
  rankByPct,
  _resetSpotCache,
} from "../src/server/spot.ts";
import {
  detectAnomalies,
  ingestSpotSnapshot,
  listAnomalies,
  _resetAnomaly,
  _pushAnomalyEvent,
  ANOMALY_SURGE_PCT,
  ANOMALY_VOLUME_RATIO,
  ANOMALY_LIMIT_UP_PCT,
  ANOMALY_LIMIT_DOWN_PCT,
  ANOMALY_MAX_EVENTS,
  type SnapshotTick,
} from "../src/server/anomaly.ts";

// ---------------------------------------------------------------------------
// akshare.ts: normalizeSpotItems
// ---------------------------------------------------------------------------

test("normalizeSpotItems：规整合法行、丢弃缺 code 行、数值容错", () => {
  const rows = [
    { code: "SH600001", name: "测试股", price: 12.34, pct_chg: 5.2, volume: 123, amount: 456.7 },
    { code: "", name: "无码行" }, // 丢弃
    { code: "SZ000002", name: null, price: "abc", pct_chg: null, volume: undefined, amount: NaN },
    "not-an-object",
  ];
  const out = normalizeSpotItems(rows);
  assert.equal(out.length, 2);
  assert.equal(out[0].code, "SH600001");
  assert.equal(out[0].price, 12.34);
  assert.equal(out[1].code, "SZ000002");
  // 注意：null/undefined → null（不虚构 0）；真正非法字符串/NaN 才落 null。
  assert.equal(out[1].price, null); // "abc" 非法
  assert.equal(out[1].pct_chg, null); // null → null
  assert.equal(out[1].volume, null); // undefined → null
  assert.equal(out[1].amount, null); // NaN → null
  assert.equal(normalizeSpotItems(null).length, 0);
  assert.equal(normalizeSpotItems("x").length, 0);
});

// ---------------------------------------------------------------------------
// spot.ts: parseSpotLimit / rankByPct
// ---------------------------------------------------------------------------

test("parseSpotLimit：非法回退默认，越界裁剪到 1~100", () => {
  assert.equal(parseSpotLimit(undefined), 20);
  assert.equal(parseSpotLimit(""), 20);
  assert.equal(parseSpotLimit("abc"), 20);
  assert.equal(parseSpotLimit("0"), 1);
  assert.equal(parseSpotLimit("-5"), 1);
  assert.equal(parseSpotLimit("999"), 100);
  assert.equal(parseSpotLimit("7"), 7);
  assert.equal(parseSpotLimit("3.9"), 3);
});

test("rankByPct：按 pct_chg 降序、缺涨幅行不参与、limit 截断、同涨幅按代码稳定", () => {
  const stocks = [
    { code: "SZ000003", name: "c", price: 3, pct_chg: 5.0, volume: 1, amount: 1 },
    { code: "SH600001", name: "a", price: 1, pct_chg: 9.9, volume: 1, amount: 1 },
    { code: "SZ000002", name: "b", price: 2, pct_chg: 9.9, volume: 1, amount: 1 },
    { code: "SZ000004", name: "d", price: 4, pct_chg: null, volume: 1, amount: 1 },
    { code: "SZ000005", name: "e", price: 5, pct_chg: -1, volume: 1, amount: 1 },
  ];
  const ranked = rankByPct(stocks, 10);
  // 同涨幅 9.9：SH600001 < SZ000002（代码升序稳定排序）
  assert.deepEqual(ranked.map((s) => s.code), ["SH600001", "SZ000002", "SZ000003", "SZ000005"]);
  const top2 = rankByPct(stocks, 2);
  assert.equal(top2.length, 2);
  assert.equal(top2[0].code, "SH600001");
});

// ---------------------------------------------------------------------------
// spot.ts: getSpotRank（30s 进程缓存 + 降级不缓存）
// ---------------------------------------------------------------------------

/**
 * 注入方式说明：ESM 命名导出不可赋值，spot.ts 内部通过 akshare.js 的
 * httpFetchSpot（其内部读 akshareBaseUrl()）发真实请求；单测用环境变量
 * AKSHARE_BASE_URL 指向本地 HTTP stub 替身，不打真实侧车/东财。
 */

/** 本地 stub 侧车：按脚本返回 /spot 响应（failStub.value = true 时回 503） */
const failStub: { value: boolean } = { value: false };
async function startSpotStub(handler: (req: URL) => unknown, port = 0): Promise<{ close: () => Promise<void>; base: string }> {
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://localhost");
    const body = failStub.value
      ? { __status: 503, ok: false, degraded: true, reason: "上游挂了" }
      : handler(url);
    res.setHeader("Content-Type", "application/json");
    res.statusCode = (body as { __status?: number }).__status ?? 200;
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${(addr as { port: number }).port}`;
  return { close: () => new Promise((resolve) => server.close(resolve)), base };
}

const FAKE_SPOT_BODY = {
  ok: true,
  data: {
    count: 3,
    stocks: [
      { code: "SH600001", name: "甲", price: 10.5, pct_chg: 5.0, volume: 100, amount: 1050 },
      { code: "SZ000002", name: "乙", price: 20.0, pct_chg: 9.9, volume: 200, amount: 4000 },
      { code: "BJ833171", name: "丙", price: 3.2, pct_chg: -2.0, volume: 50, amount: 160 },
    ],
    fetched_at: "2026-12-16T05:00:00+00:00",
  },
  schema_version: 1,
  fetched_at: "2026-12-16T05:00:00+00:00",
};

test("getSpotRank：侧车正常 → TopN 降序 + limit 生效", async () => {
  _resetSpotCache();
  const savedBase = process.env.AKSHARE_BASE_URL;
  const stub = await startSpotStub(() => FAKE_SPOT_BODY);
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    const r = await getSpotRank("2");
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.stocks.length, 2);
      assert.equal(r.stocks[0].code, "SZ000002");
      assert.equal(r.stocks[1].code, "SH600001");
      assert.equal(r.fetchedAt, FAKE_SPOT_BODY.fetched_at);
    }
  } finally {
    process.env.AKSHARE_BASE_URL = savedBase;
    await stub.close();
  }
});

test("getSpotRank：侧车降级 → ok:false 透传 reason，不虚构", async () => {
  _resetSpotCache();
  const savedBase = process.env.AKSHARE_BASE_URL;
  const stub = await startSpotStub(() => ({ __status: 503, ok: false, degraded: true, reason: "上游挂了" }));
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    const r = await getSpotRank("10");
    assert.deepEqual(r, { ok: false, degraded: true, reason: "上游挂了" });
  } finally {
    process.env.AKSHARE_BASE_URL = savedBase;
    await stub.close();
  }
});

test("getSpotSnapshot：30s 进程缓存命中（第二次不再打侧车）+ 降级不缓存", async () => {
  _resetSpotCache();
  const savedBase = process.env.AKSHARE_BASE_URL;
  let hits = 0;
  let fail = false;
  const stub = await startSpotStub(() => {
    hits += 1;
    if (fail) return { __status: 503, ok: false, degraded: true, reason: "down" };
    return FAKE_SPOT_BODY;
  });
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    const s1 = await getSpotSnapshot();
    const s2 = await getSpotSnapshot();
    assert.ok("stocks" in s1 && "stocks" in s2);
    assert.equal(hits, 1); // 命中 30s 进程缓存
    // 降级不被缓存污染：清缓存后侧车恢复 → 立即成功
    _resetSpotCache();
    fail = true;
    const s3 = await getSpotSnapshot();
    assert.ok(!("stocks" in s3));
    fail = false;
    _resetSpotCache();
    const s4 = await getSpotSnapshot();
    assert.ok("stocks" in s4);
    assert.equal(hits, 3);
  } finally {
    process.env.AKSHARE_BASE_URL = savedBase;
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// anomaly.ts: 纯函数 detectAnomalies（合成快照序列）
// ---------------------------------------------------------------------------

const T0 = "2026-12-16T01:00:00+00:00"; // 北京 09:00
const plus30s = (iso: string) => new Date(Date.parse(iso) + 30_000).toISOString();

function q(code: string, price: number | null, pct: number | null, volume: number | null = 100) {
  return { code, name: code, price, pct_chg: pct, volume, amount: 1000 };
}

test("detectAnomalies：拉升（30s 内涨幅 >= 3%）", () => {
  const prev: SnapshotTick = { ts: T0, stocks: [q("SH600001", 10.0, 1.0)] };
  const curr: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600001", 10.4, 5.0)] };
  const evs = detectAnomalies(prev, curr);
  const surge = evs.filter((e) => e.kind === "拉升");
  assert.equal(surge.length, 1);
  assert.equal(surge[0].code, "SH600001");
  assert.ok(surge[0].detail.includes("4.00"));
});

test("detectAnomalies：拉升边界（恰好 3% 触发；2.9% 不触发）", () => {
  const prev: SnapshotTick = { ts: T0, stocks: [q("SH600001", 10.0, 1.0)] };
  const exact: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600001", 10.3, 4.0)] };
  assert.equal(detectAnomalies(prev, exact).filter((e) => e.kind === "拉升").length, 1);
  const below: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600001", 10.29, 3.9)] };
  assert.equal(detectAnomalies(prev, below).filter((e) => e.kind === "拉升").length, 0);
});

test("detectAnomalies：快照间隔超 5 分钟窗口不判拉升", () => {
  const prev: SnapshotTick = { ts: T0, stocks: [q("SH600001", 10.0, 1.0)] };
  const later: SnapshotTick = { ts: new Date(Date.parse(T0) + 6 * 60_000).toISOString(), stocks: [q("SH600001", 11.0, 10.0)] };
  const evs = detectAnomalies(prev, later);
  assert.equal(evs.filter((e) => e.kind === "拉升").length, 0);
});

test("detectAnomalies：放量（量比 >= 2；1.9 不触发；前量 0/缺失不判）", () => {
  const prev: SnapshotTick = { ts: T0, stocks: [q("SZ000002", 10.0, 1.0, 100)] };
  const heavy: SnapshotTick = { ts: plus30s(T0), stocks: [q("SZ000002", 10.0, 1.0, 200)] };
  assert.equal(detectAnomalies(prev, heavy).filter((e) => e.kind === "放量").length, 1);
  const light: SnapshotTick = { ts: plus30s(T0), stocks: [q("SZ000002", 10.0, 1.0, 190)] };
  assert.equal(detectAnomalies(prev, light).filter((e) => e.kind === "放量").length, 0);
  const zeroPrev: SnapshotTick = { ts: T0, stocks: [q("SZ000002", 10.0, 1.0, 0)] };
  assert.equal(detectAnomalies(zeroPrev, heavy).filter((e) => e.kind === "放量").length, 0);
});

test("detectAnomalies：封板（穿越 +9.9%）与开板（跌回）", () => {
  const prev: SnapshotTick = { ts: T0, stocks: [q("SH600003", 10.0, 5.0)] };
  const sealed: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600003", 11.0, 10.0)] };
  const evs1 = detectAnomalies(prev, sealed);
  assert.equal(evs1.filter((e) => e.kind === "封板").length, 1);
  // 已在板上 → 不重复报封板
  const evs2 = detectAnomalies(sealed, { ts: plus30s(sealed.ts), stocks: [q("SH600003", 11.0, 10.0)] });
  assert.equal(evs2.filter((e) => e.kind === "封板").length, 0);
  // 开板：板上 → 板下
  const opened: SnapshotTick = { ts: plus30s(sealed.ts), stocks: [q("SH600003", 10.8, 8.0)] };
  const evs3 = detectAnomalies(sealed, opened);
  assert.equal(evs3.filter((e) => e.kind === "开板").length, 1);
});

test("detectAnomalies：跌停封板/开板（-9.9% 线）", () => {
  const prev: SnapshotTick = { ts: T0, stocks: [q("SZ000004", 10.0, -5.0)] };
  const limitDown: SnapshotTick = { ts: plus30s(T0), stocks: [q("SZ000004", 9.0, -10.0)] };
  assert.equal(detectAnomalies(prev, limitDown).filter((e) => e.kind === "封板").length, 1);
  const opened: SnapshotTick = { ts: plus30s(limitDown.ts), stocks: [q("SZ000004", 9.2, -8.0)] };
  assert.equal(detectAnomalies(limitDown, opened).filter((e) => e.kind === "开板").length, 1);
});

test("detectAnomalies：新增代码/逆序时间/非法时间 不产生事件", () => {
  const prev: SnapshotTick = { ts: T0, stocks: [q("SH600001", 10.0, 1.0)] };
  const newStock: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600001", 10.0, 1.0), q("SZ000009", 5.0, 10.0)] };
  assert.equal(detectAnomalies(prev, newStock).length, 0);
  const reversed: SnapshotTick = { ts: T0, stocks: [q("SH600001", 99.0, 50.0)] };
  assert.equal(detectAnomalies(newStock, reversed).length, 0); // 时间倒流
  const badTs: SnapshotTick = { ts: "not-a-time", stocks: [] };
  assert.equal(detectAnomalies(badTs, newStock).length, 0);
});

test("阈值常量本批写死：拉升3%/量比2/涨跌停±9.9%/上限500", () => {
  assert.equal(ANOMALY_SURGE_PCT, 3.0);
  assert.equal(ANOMALY_VOLUME_RATIO, 2.0);
  assert.equal(ANOMALY_LIMIT_UP_PCT, 9.9);
  assert.equal(ANOMALY_LIMIT_DOWN_PCT, -9.9);
  assert.equal(ANOMALY_MAX_EVENTS, 500);
});

// ---------------------------------------------------------------------------
// anomaly.ts: ingestSpotSnapshot + listAnomalies（事件流内存环形上限）
// ---------------------------------------------------------------------------

test("ingestSpotSnapshot：首喂只记基线，第二次差值产生事件；listAnomalies 新的在前", async () => {
  _resetAnomaly();
  const base: SnapshotTick = { ts: T0, stocks: [q("SH600001", 10.0, 1.0)] };
  const added1 = ingestSpotSnapshot(base);
  assert.equal(added1.length, 0);
  const surge: SnapshotTick = { ts: plus30s(T0), stocks: [q("SH600001", 10.5, 6.0)] };
  const added2 = ingestSpotSnapshot(surge);
  assert.ok(added2.length >= 1);
  const listed = listAnomalies();
  assert.equal(listed.count, added2.length);
  assert.equal(listed.events[0].ts, surge.ts); // 新的在前
});

test("listAnomalies：非今日 date 返回空列表（事件流只保留当日）", async () => {
  _resetAnomaly();
  ingestSpotSnapshot({ ts: T0, stocks: [q("SH600001", 10.0, 1.0)] });
  ingestSpotSnapshot({ ts: plus30s(T0), stocks: [q("SH600001", 10.5, 6.0)] });
  const r = listAnomalies("2000-01-01");
  assert.equal(r.count, 0);
  assert.deepEqual(r.events, []);
});

test("事件流环形上限：超过 500 条裁掉最旧", () => {
  _resetAnomaly();
  for (let i = 0; i < 505; i++) {
    _pushAnomalyEvent({
      kind: "拉升",
      code: `SH6000${i % 10}`,
      ts: new Date(Date.parse(T0) + i * 1000).toISOString(),
      price: 1,
      pctChg: 5,
      detail: `e${i}`,
    });
  }
  const listed = listAnomalies();
  assert.equal(listed.count, ANOMALY_MAX_EVENTS);
  assert.equal(listed.events[0].detail, "e504"); // 最旧的 e0..e4 被裁掉
});

// ---------------------------------------------------------------------------
// API 路由：GET /api/spot/rank + GET /api/anomaly（经 createApp 真路由）
// ---------------------------------------------------------------------------

import { openDb, closeDb } from "../src/server/db.ts";
import { createApp } from "../src/server/index.ts";

async function startApp(env: Record<string, string | undefined> = {}) {
  closeDb();
  openDb({ file: ":memory:" });
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${(addr as { port: number }).port}`;
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return { server, base, restore };
}

test("API：GET /api/spot/rank 走 stub 侧车（TopN 降序）；降级 503 透传 reason", async () => {
  _resetSpotCache();
  const stub = await startSpotStub(() => FAKE_SPOT_BODY);
  const { server, base, restore } = await startApp({ AKSHARE_BASE_URL: stub.base });
  try {
    const r1 = await fetch(`${base}/api/spot/rank?limit=2`);
    assert.equal(r1.status, 200);
    const b1 = (await r1.json()) as { ok: boolean; degraded: boolean; stocks: { code: string }[] };
    assert.equal(b1.ok, true);
    assert.equal(b1.degraded, false);
    assert.equal(b1.stocks.length, 2);
    assert.equal(b1.stocks[0].code, "SZ000002");

    // 降级：侧车 503 → 路由 503 + degraded 透传（清缓存强制重取）
    _resetSpotCache();
    const savedFail = failStub;
    failStub.value = true;
    const r2 = await fetch(`${base}/api/spot/rank?limit=2`);
    assert.equal(r2.status, 503);
    const b2 = (await r2.json()) as { ok: boolean; degraded: boolean; reason: string };
    assert.equal(b2.ok, false);
    assert.equal(b2.degraded, true);
    assert.equal(b2.reason, "上游挂了");
    failStub.value = savedFail.value;
  } finally {
    restore();
    await server.close();
    await stub.close();
    closeDb();
  }
});

test("API：GET /api/anomaly 返回事件流；非法 date 400；旧日期空列表", async () => {
  _resetAnomaly();
  const { server, base, restore } = await startApp();
  try {
    // 注入一条事件后查询
    _pushAnomalyEvent({
      kind: "拉升",
      code: "SH600001",
      ts: new Date().toISOString(),
      price: 10.5,
      pctChg: 5,
      detail: "测试事件",
    });
    const r1 = await fetch(`${base}/api/anomaly`);
    assert.equal(r1.status, 200);
    const b1 = (await r1.json()) as { date: string; count: number; events: { code: string }[] };
    assert.ok(b1.count >= 1);
    assert.equal(b1.events[0].code, "SH600001");

    // 非今日 date → 空列表（事件只保留当日）
    const r2 = await fetch(`${base}/api/anomaly?date=2000-01-01`);
    assert.equal(r2.status, 200);
    const b2 = (await r2.json()) as { count: number };
    assert.equal(b2.count, 0);

    // 非法 date → 400
    const r3 = await fetch(`${base}/api/anomaly?date=2026-02-31`);
    assert.equal(r3.status, 400);
  } finally {
    restore();
    await server.close();
    closeDb();
  }
});
