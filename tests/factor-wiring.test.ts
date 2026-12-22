/**
 * 批1a收尾（M1）：复权因子生产接线端到端用例
 * ================================
 * 链路：mock 侧车 /api/factors（真实 HTTP stub）→ syncKlines 落库 adj_factor
 * → GET /api/klines/:code?adjust=qfq|hf|none 与 none 差值符合手算；
 * 侧车降级 → 因子列保持 NULL、K线照常返回原价（不虚造）。
 *
 * K线数据源通过 syncKlines 的 fetchKlines 注入替身（不联网）；
 * 因子走 AKSHARE_BASE_URL 指向本地 stub（测完整信封解析与降级语义）。
 * 手算基准（10送10除权日 2026-01-06）：真因子 [1, 2]：
 *   none: close [10, 5]；hf: [10, 10]（历史价不缩水）；qfq: [5, 5]（最新价=盘面）。
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { syncKlines, syncAdjustFactors, getStoredKlines } from "../src/server/klines.ts";
import { httpFetchFactor, normalizeFactorItems } from "../src/server/akshare.ts";
import { createApp } from "../src/server/index.ts";
import type { Kline } from "../src/shared/types.ts";

beforeEach(() => {
  closeDb();
  openDb({ file: ":memory:" });
});

// ---------------------------------------------------------------------------
// 本地 stub 侧车（独立实例：无共享状态，按脚本返回；端口 0 自选）
// ---------------------------------------------------------------------------

interface StubScript {
  status?: number;
  body?: unknown;
}

async function startFactorStub(script: () => StubScript): Promise<{ close: () => Promise<void>; base: string; calls: () => number }> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    const s = script();
    res.setHeader("Content-Type", "application/json");
    res.statusCode = s.status ?? 200;
    res.end(JSON.stringify(s.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    close: () => new Promise((resolve) => server.close(resolve)),
    base: `http://127.0.0.1:${addr.port}`,
    calls: () => hits,
  };
}

/** 侧车 /api/factors 成功信封（含除权日因子序列，10送10 场景） */
function factorsEnvelope(factors: { date: string; adj_factor: number }[], code = "SH600001") {
  return {
    ok: true,
    data: { count: factors.length, factors, code },
    schema_version: 1,
    fetched_at: "2026-12-17T04:00:00+00:00",
  };
}

/** 注入版 syncKlines：K线替身（10送10：01-05 收 10，01-06 除权后收 5） */
const K_ROWS: Kline[] = [
  { date: "2026-01-05", open: 10.0, high: 10.2, low: 9.8, close: 10.0, volume: 1000, source: "test" },
  { date: "2026-01-06", open: 5.0, high: 5.2, low: 4.8, close: 5.0, volume: 2000, source: "test" },
];

function injectedSyncKlines(rows: Kline[]) {
  return (code: string, options: { count?: number } = {}) =>
    syncKlines(code, { ...options, fetchKlines: async () => rows });
}

/** 环境变量隔离：用 delete 还原（= undefined 会写入字面量字符串污染后续测试） */
function saveBase(): string | undefined {
  return process.env.AKSHARE_BASE_URL;
}
function restoreBase(saved: string | undefined): void {
  if (saved === undefined) delete process.env.AKSHARE_BASE_URL;
  else process.env.AKSHARE_BASE_URL = saved;
}

// ---------------------------------------------------------------------------
// E2E ①：mock 侧车因子 → syncKlines 落库 → qfq/hf/none 差值符合手算
// ---------------------------------------------------------------------------

test("E2E：mock 侧车因子序列 → syncKlines 回填 adj_factor → qfq/hf 手算差值正确", async () => {
  const saved = saveBase();
  const stub = await startFactorStub(() => ({
    body: factorsEnvelope([
      { date: "2026-01-05", adj_factor: 1 },
      { date: "2026-01-06", adj_factor: 2 },
    ]),
  }));
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    const sync = await syncKlines("SH600001", { fetchKlines: async () => K_ROWS });
    assert.equal(sync.inserted, 2);
    assert.match(sync.factorNote ?? "", /^updated:2$/, `因子应回填 2 行，实际 ${sync.factorNote}`);

    // 库内因子列已回填
    const stored = getStoredKlines("SH600001");
    assert.deepEqual(stored.map((r) => r.adjFactor), [1, 2]);
    assert.deepEqual(stored.map((r) => r.qfqPrice), [null, null], "qfq_price 预计算列本批不回填");

    // 走完整 API 层验证三种口径
    const app = createApp({ syncKlines: injectedSyncKlines(K_ROWS) });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.on("listening", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const get = async (adjust: string) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/klines/SH600001?adjust=${adjust}`);
        assert.equal(res.status, 200);
        return (await res.json()) as { rows: { date: string; close: number; open: number }[] };
      };
      const none = await get("none");
      assert.deepEqual(none.rows.map((r) => r.close), [10, 5], "none 原价");

      const hf = await get("hf");
      assert.deepEqual(hf.rows.map((r) => r.close), [10, 10], "hf = 原价 × 因子（历史价不缩水）");
      assert.deepEqual(hf.rows.map((r) => r.open), [10, 10], "hf OHLC 同比缩放");

      const qfq = await get("qfq");
      assert.deepEqual(qfq.rows.map((r) => r.close), [5, 5], "qfq = 原价 × 因子/最新因子（最新价=盘面）");
      assert.deepEqual(qfq.rows.map((r) => r.open), [5, 5], "qfq OHLC 同比缩放");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    restoreBase(saved);
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// E2E ②：侧车降级 → 因子列保持 NULL、K线照常返回原价（不炸同步）
// ---------------------------------------------------------------------------

test("E2E：侧车降级 503 → K线同步照常、因子列保持 NULL、原价返回", async () => {
  const saved = saveBase();
  const stub = await startFactorStub(() => ({
    status: 503,
    body: { ok: false, degraded: true, reason: "upstream akshare failed: down" },
  }));
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    const sync = await syncKlines("SH600001", { fetchKlines: async () => K_ROWS });
    assert.equal(sync.inserted, 2, "K线同步不受因子降级影响");
    assert.match(sync.factorNote ?? "", /^skipped:/, `降级应记 skipped，实际 ${sync.factorNote}`);

    const stored = getStoredKlines("SH600001");
    assert.deepEqual(stored.map((r) => r.adjFactor), [null, null], "因子列保持 NULL");
    assert.deepEqual(stored.map((r) => r.close), [10, 5], "原价不变");

    // API 层：adjust=hf/qfq 无因子 → 原样返回（不误乘）
    const app = createApp({ syncKlines: injectedSyncKlines(K_ROWS) });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.on("listening", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      for (const adjust of ["none", "hf", "qfq"]) {
        const res = await fetch(`http://127.0.0.1:${port}/api/klines/SH600001?adjust=${adjust}`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as { rows: { close: number }[] };
        assert.deepEqual(body.rows.map((r) => r.close), [10, 5], `${adjust} 无因子原样返回`);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    restoreBase(saved);
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// E2E ③：侧车彻底不可达（连接拒绝）→ fetchFactor 降级不抛、K线同步不炸
// ---------------------------------------------------------------------------

test("E2E：侧车不可达 → syncKlines 照常完成，因子列 NULL", async () => {
  const saved = saveBase();
  process.env.AKSHARE_BASE_URL = "http://127.0.0.1:9"; // discard 端口，连接即拒绝
  try {
    const sync = await syncKlines("SH600001", { fetchKlines: async () => K_ROWS });
    assert.equal(sync.inserted, 2, "K线同步照常");
    assert.ok(sync.factorNote?.startsWith("skipped:") || sync.factorNote?.startsWith("error:"), `应降级不炸，实际 ${sync.factorNote}`);
    const stored = getStoredKlines("SH600001");
    assert.deepEqual(stored.map((r) => r.adjFactor), [null, null]);
    assert.deepEqual(stored.map((r) => r.close), [10, 5]);
  } finally {
    restoreBase(saved);
  }
});

// ---------------------------------------------------------------------------
// syncAdjustFactors 单测：无本地K线跳过；因子日期对齐（多余因子行不写）
// ---------------------------------------------------------------------------

test("syncAdjustFactors：无本地K线 → skipped 且不发起请求", async () => {
  const saved = saveBase();
  const stub = await startFactorStub(() => ({ body: factorsEnvelope([{ date: "2026-01-05", adj_factor: 1 }]) }));
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    const r = await syncAdjustFactors("SH600001");
    assert.deepEqual(r, { skipped: "no-local-klines" });
    assert.equal(stub.calls(), 0, "不应发起任何因子请求");
  } finally {
    restoreBase(saved);
    await stub.close();
  }
});

test("syncAdjustFactors：只更新库内已有 (code,date) 行，因子多余日期不写", async () => {
  const saved = saveBase();
  const stub = await startFactorStub(() => ({
    body: factorsEnvelope([
      { date: "2026-01-05", adj_factor: 1 },
      { date: "2026-01-06", adj_factor: 2 },
      { date: "2026-01-07", adj_factor: 2.5 }, // 库内无此K线行
    ]),
  }));
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    await syncKlines("SH600001", { fetchKlines: async () => K_ROWS });
    const r = await syncAdjustFactors("SH600001");
    assert.deepEqual(r, { updated: 2 }, "只应对齐库内两行");
    const stored = getStoredKlines("SH600001");
    assert.deepEqual(stored.map((r2) => r2.adjFactor), [1, 2]);
  } finally {
    restoreBase(saved);
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// httpFetchFactor 信封解析单测（新协议 factors + 旧协议 records 兼容 + 脏行）
// ---------------------------------------------------------------------------

test("httpFetchFactor：解析侧车信封 {ok,data:{factors}}，脏行丢弃、code 回填", async () => {
  const saved = saveBase();
  const stub = await startFactorStub(() => ({
    body: {
      ok: true,
      data: {
        count: 3,
        code: "SH600001",
        factors: [
          { date: "2026-01-05", adj_factor: 1 },
          { date: "bad-date", adj_factor: 2 }, // 日期非法 → 丢弃
          { date: "2026-01-06", adj_factor: -1 }, // 因子非法 → 丢弃
          { date: "2026-01-07" }, // 缺因子 → 丢弃
        ],
      },
      schema_version: 1,
      fetched_at: "2026-12-17T04:00:00+00:00",
    },
  }));
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    const r = await httpFetchFactor("SH600001", { start: "2026-01-05" });
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.records.length, 1);
      assert.deepEqual(r.records[0], { code: "SH600001", date: "2026-01-05", adjFactor: 1, qfqPrice: null });
    }
  } finally {
    restoreBase(saved);
    await stub.close();
  }
});

test("httpFetchFactor：降级 503 与非信封响应均降级不抛", async () => {
  const saved = saveBase();
  const stub = await startFactorStub(() => ({ status: 503, body: { ok: false, degraded: true, reason: "down" } }));
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    const r = await httpFetchFactor("SH600001");
    assert.equal(r.ok, false);
    // T05-C 版本演进：网关接线后非 200 上游信封的 reason 原样透传（与 spot 503+reason 契约对齐），
    // 旧锁字符串「侧车响应 503」为客户端自拼接，由上游 reason 取代（信封形状不变）。
    assert.ok(r.ok === false && r.reason.includes("down"));
  } finally {
    restoreBase(saved);
    await stub.close();
  }

  // ok:true 但缺 factors/records 数组 → 结构不符降级
  const stub2 = await startFactorStub(() => ({ body: { ok: true, data: {} } }));
  process.env.AKSHARE_BASE_URL = stub2.base;
  try {
    const r2 = await httpFetchFactor("SH600001");
    assert.equal(r2.ok, false);
    assert.ok(r2.ok === false && r2.reason.includes("结构不符"));
  } finally {
    restoreBase(saved);
    await stub2.close();
  }
});

test("normalizeFactorItems：非法输入返回空数组，qfq_price 合法值透传", () => {
  assert.equal(normalizeFactorItems(null, "SH600001").length, 0);
  assert.equal(normalizeFactorItems("x", "SH600001").length, 0);
  const rows = normalizeFactorItems(
    [
      { date: "2026-01-05", adj_factor: 1.5, qfq_price: 9.9 },
      { date: "2026-01-06", adj_factor: 2, qfq_price: 0 }, // 非法 qfq → null
      { date: "2026-01-06", adj_factor: 2, qfq_price: "abc" }, // 非法 qfq → null
    ],
    "SZ000002",
  );
  assert.equal(rows.length, 3);
  assert.equal(rows[0]!.qfqPrice, 9.9);
  assert.equal(rows[1]!.qfqPrice, null);
  assert.equal(rows[2]!.qfqPrice, null);
  assert.equal(rows[0]!.code, "SZ000002");
});
