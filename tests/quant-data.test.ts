/**
 * Q1 SDK 用例（src/server/quant/data.ts）
 * ================================
 * 离线单测为主（内存库 + 注入替身，不打真实网络）：
 * - SH600519 klines+factor 双份（qfq 信号口径 + adj_factor 列）——替身注入；
 * - count 上限评估用例（按实测结论写死上界：上游 2001，契约 1600）；
 * - limitUp/Down 计算用例（各板块+ST+ETF 双表）；
 * - tradeDates/limitPool/riskContext 出参契约（替身/降级语义）；
 * 真实网络实测（SH510300 ETF K 线 + 侧车因子）走 run 特性：QUANT_LIVE_TESTS=1 时
 * 才执行（CI/常规测试不打真实网络，本地验收手动跑一次并记录）。
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { data, limitPriceOf } from "../src/server/quant/data.ts";
import type { Kline } from "../src/shared/types.ts";

beforeEach(() => {
  closeDb();
  openDb({ file: ":memory:" });
});

/** 往内存库写一根日K */
function insertKline(
  code: string,
  date: string,
  close: number,
  opts: { adjFactor?: number | null; qfqPrice?: number | null } = {},
) {
  getDb()
    .prepare(
      `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at, adj_factor, qfq_price)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      code,
      date,
      close,
      close * 1.02,
      close * 0.98,
      close,
      10000,
      "test",
      "2026-01-01T00:00:00Z",
      opts.adjFactor ?? null,
      null,
    );
}

function insertMeta(code: string, name: string | null, listDate: string | null, isSt: number) {
  getDb()
    .prepare("INSERT INTO stock_meta (code, name, list_date, is_st) VALUES (?, ?, ?, ?)")
    .run(code, name, listDate, isSt);
}

/** 环境变量隔离（AKSHARE_BASE_URL：用 delete 还原，防字面量 undefined 污染） */
function saveBase(): string | undefined {
  return process.env.AKSHARE_BASE_URL;
}
function restoreBase(saved: string | undefined): void {
  if (saved === undefined) delete process.env.AKSHARE_BASE_URL;
  else process.env.AKSHARE_BASE_URL = saved;
}

/** 本地侧车替身（/api/factors 等信封）；query 为原始 query string（B1：供参数转发断言） */
async function startStub(handler: (path: string, query: string) => { status?: number; body: unknown }): Promise<{
  close: () => Promise<void>;
  base: string;
}> {
  const server = http.createServer((req: { url?: string }, res: { setHeader: (k: string, v: string) => void; statusCode: number; end: (s: string) => void }) => {
    const full = req.url ?? "/";
    const qIdx = full.indexOf("?");
    const s = handler(qIdx === -1 ? full : full.slice(0, qIdx), qIdx === -1 ? "" : full.slice(qIdx + 1));
    res.setHeader("Content-Type", "application/json");
    res.statusCode = s.status ?? 200;
    res.end(JSON.stringify(s.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    close: () => new Promise((resolve) => server.close(resolve)),
    base: `http://127.0.0.1:${addr.port}`,
  };
}

// ---------------------------------------------------------------------------
// SH600519：klines + factor 双份（qfq 信号口径 + adj_factor）
// ---------------------------------------------------------------------------

test("SDK：SH600519 klines+factor 双份——qfq 现算信号口径与 adj_factor 列并存", async () => {
  // 10送10 场景：01-05 收 10（因子 1），01-06 除权收 5（因子 2）
  insertKline("SH600519", "2026-01-05", 10, { adjFactor: 1 });
  insertKline("SH600519", "2026-01-06", 5, { adjFactor: 2 });
  const saved = saveBase();
  const stub = await startStub(() => ({
    body: {
      ok: true,
      data: {
        count: 2,
        factors: [
          { date: "2026-01-05", adj_factor: 1 },
          { date: "2026-01-06", adj_factor: 2 },
        ],
        code: "SH600519",
      },
      schema_version: 1,
      fetched_at: "2026-12-17T04:00:00+00:00",
    },
  }));
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    // klines：qfq 口径（信号用）：最新价=盘面 5，历史价=10×(1/2)=5
    const kqfq = await data.klines("SH600519", {
      count: 10,
      adjust: "qfq",
      fetchKlines: async () => [],
    });
    assert.equal(kqfq.ok, true);
    if (kqfq.ok) {
      assert.equal(kqfq.adjust, "qfq");
      assert.deepEqual(
        kqfq.rows.map((r) => r.close),
        [5, 5],
        "qfq 全序列应同尺度（最新价=盘面）",
      );
      assert.deepEqual(
        kqfq.rows.map((r) => r.open),
        [5, 5],
        "qfq OHLC 同比缩放",
      );
    }

    // klines：hf 口径（历史价不缩水）：10×1=10，5×2=10
    const khf = await data.klines("SH600519", {
      count: 10,
      adjust: "hf",
      fetchKlines: async () => [],
    });
    assert.equal(khf.ok, true);
    if (khf.ok) {
      assert.deepEqual(
        khf.rows.map((r) => r.close),
        [10, 10],
        "hf = 原价 × 该行因子",
      );
    }

    // klines none：原样
    const knone = await data.klines("SH600519", {
      count: 10,
      adjust: "none",
      fetchKlines: async () => [],
    });
    assert.equal(knone.ok, true);
    if (knone.ok) {
      assert.deepEqual(
        knone.rows.map((r) => r.close),
        [10, 5],
        "none 原价",
      );
      // 双份之二：adj_factor 列原样在行上（供因子策略直接消费）
      assert.deepEqual(
        knone.rows.map((r) => r.adjFactor),
        [1, 2],
        "adj_factor 列应随行返回",
      );
    }

    // factors：侧车信封转发（{date, adj_factor}，首日锚定 1.0 语义由侧车保证）
    const f = await data.factors("SH600519", { from: "2026-01-01", to: "2026-01-31" });
    assert.equal(f.ok, true, `factors 应成功：${!f.ok ? f.reason : ""}`);
    if (f.ok) {
      assert.equal(f.code, "SH600519");
      assert.deepEqual(
        f.factors.map((x) => x.adj_factor),
        [1, 2],
        "因子序列应为 [1, 2]（首日锚定 1.0）",
      );
      assert.equal(f.factors[0]!.date, "2026-01-05");
    }
  } finally {
    restoreBase(saved);
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// count 上限（≥1600 评估，按实测结论写死上界）
// ---------------------------------------------------------------------------

test("SDK：count 上限按实测写死——1600 可用，>1600 抛 400（不静默裁剪）", async () => {
  insertKline("SH600519", "2026-01-05", 10);
  // 1600（契约上限）不抛参数错（数据不足时降级走 sync，替身返回空→本地多少给多少）
  const r = await data.klines("SH600519", { count: 1600, fetchKlines: async () => [] });
  assert.equal(r.ok, true, "count=1600（契约上限）应为合法参数");

  // 1601 起超出契约上限：400
  await assert.rejects(
    () => data.klines("SH600519", { count: 1601, fetchKlines: async () => [] }),
    (err: Error & { status?: number }) => {
      assert.equal(err.status, 400);
      assert.match(err.message, /超出契约上限/);
      return true;
    },
    "count=1601 应抛 400（契约上限 1600）",
  );

  // 非法 count：0/负数/非整数/NaN
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(
      () => data.klines("SH600519", { count: bad, fetchKlines: async () => [] }),
      (err: Error & { status?: number }) => err.status === 400,
      `count=${bad} 应抛 400`,
    );
  }
});

test("SDK：getStoredKlines LIMIT 语义保持——先取最近 N 根再反转升序（契约不破坏）", async () => {
  // 写 30 根，取最近 10 根：必须返回 2026-01-21 ~ 2026-01-30 升序
  for (let i = 0; i < 30; i++) {
    const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    insertKline("SH600519", date, 1 + i);
  }
  const r = await data.klines("SH600519", { count: 10, fetchKlines: async () => [] });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.rows.length, 10);
    assert.equal(r.rows[0]!.date, "2026-01-21", "必须是最近的 N 根，不是最早的 N 根");
    assert.equal(r.rows[9]!.date, "2026-01-30");
    for (let i = 1; i < r.rows.length; i++) {
      assert.ok(r.rows[i - 1]!.date < r.rows[i]!.date);
    }
  }
});

// ---------------------------------------------------------------------------
// SH510300 ETF 实测（真实网络：腾讯源 K 线 + 侧车因子；本地验收已跑，记录见报告）
// ---------------------------------------------------------------------------

const LIVE = process.env.QUANT_LIVE_TESTS === "1";

test("SDK：SH510300 ETF K 线实测（真实网络，QUANT_LIVE_TESTS=1 时跑）", { skip: !LIVE }, async () => {
  const r = await data.klines("SH510300", { count: 1600, adjust: "qfq" });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.ok(r.rows.length > 800, `ETF 单次 1600 根实测应 >800 行，实际 ${r.rows.length}`);
    // 升序
    for (let i = 1; i < r.rows.length; i++) {
      assert.ok(r.rows[i - 1]!.date < r.rows[i]!.date);
    }
    // qfq 行为：有因子的行 qfq 收盘应为正数且与原价同数量级
    const last = r.rows[r.rows.length - 1]!;
    assert.ok(last.close > 0);
  }
});

test("SDK：SH510300 ETF 因子实测（侧车真实网络，QUANT_LIVE_TESTS=1 时跑）", { skip: !LIVE }, async () => {
  const f = await data.factors("SH510300", {});
  // 腾讯源对 ETF 因子支持实测：侧车推导成功（2026-12-17 实测 ok，3538 行，首日 2012-05-28 锚定 1.0）
  assert.equal(f.ok, true, `侧车 ETF 因子实测应成功：${!f.ok ? f.reason : ""}`);
  if (f.ok) {
    assert.ok(f.factors.length > 3000, `ETF 因子行数应 >3000，实际 ${f.factors.length}`);
    assert.equal(f.factors[0]!.adj_factor, 1.0, "首日因子锚定 1.0");
  }
});

// ---------------------------------------------------------------------------
// tradeDates / limitPool / riskContext 出参契约
// ---------------------------------------------------------------------------

test("SDK：tradeDates 出参契约——升序去重 + from/to 闭区间过滤", async () => {
  const saved = saveBase();
  const stub = await startStub((path) => {
    assert.equal(path, "/trade-dates");
    return {
      body: {
        ok: true,
        data: {
          count: 4,
          trade_dates: ["2026-01-02", "2026-01-01", "2026-01-03", "2026-01-02"],
        },
        schema_version: 1,
        fetched_at: "2026-12-17T04:00:00+00:00",
      },
    };
  });
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    const all = await data.tradeDates({});
    assert.equal(all.ok, true);
    if (all.ok) {
      assert.deepEqual(all.tradeDates, ["2026-01-01", "2026-01-02", "2026-01-03"], "应升序去重");
    }
    const win = await data.tradeDates({ from: "2026-01-02", to: "2026-01-02" });
    assert.equal(win.ok, true);
    if (win.ok) {
      assert.deepEqual(win.tradeDates, ["2026-01-02"], "from/to 闭区间过滤");
    }
    // 非法日期：400
    await assert.rejects(
      () => data.tradeDates({ from: "2026-13-99" }),
      (err: Error & { status?: number }) => err.status === 400,
    );
  } finally {
    restoreBase(saved);
    await stub.close();
  }
});

test("SDK：limitPool 出参契约——date 必填（缺失 422 / 非法 400）+ 侧车信封透传", async () => {
  const saved = saveBase();
  const seenQueries: string[] = [];
  const stub = await startStub((path, query) => {
    assert.equal(path, "/limit-pool");
    if (query) seenQueries.push(query);
    return {
      body: {
        ok: true,
        data: {
          date: "20261215",
          count: 2,
          stocks: [
            { 代码: "600001", 名称: "A", 连板数: 3 },
            { 代码: "000002", 名称: "B", 连板数: 1 },
          ],
        },
        schema_version: 1,
        fetched_at: "2026-12-17T04:00:00+00:00",
      },
    };
  });
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    // 缺参：422
    await assert.rejects(
      () => data.limitPool(""),
      (err: Error & { status?: number }) => {
        assert.equal(err.status, 422);
        return true;
      },
      "缺 date 应 422（与侧车语义对齐）",
    );
    // 非法：400
    await assert.rejects(
      () => data.limitPool("2026-12-15"),
      (err: Error & { status?: number }) => err.status === 400,
      "非 YYYYMMDD 应 400",
    );
    // 正常：信封 data 透传
    const r = await data.limitPool("20261215");
    assert.equal(r.ok, true);
    if (r.ok) {
      const d = r.data as { date: string; count: number; stocks: unknown[] };
      assert.equal(d.date, "20261215");
      assert.equal(d.count, 2);
      assert.equal(d.stocks.length, 2);
    }
    // 参数转发回归锁（B1）：date 必须写入 query string，缺参即侧车 422
    assert.ok(
      seenQueries.some((q) => q.includes("date=")),
      `sidecarGet 必须把 params 写入 URL query（B1 回归锁），实际请求 query：${JSON.stringify(seenQueries)}`,
    );
  } finally {
    restoreBase(saved);
    await stub.close();
  }
});

test("SDK：limitPool 降级——侧车 503 → ok:false + degraded + reason（不虚造）", async () => {
  const saved = saveBase();
  const stub = await startStub(() => ({
    status: 503,
    body: { ok: false, degraded: true, reason: "upstream akshare failed: down", schema_version: 1 },
  }));
  process.env.AKSHARE_BASE_URL = stub.base;
  try {
    const r = await data.limitPool("20261215");
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.degraded, true);
      assert.match(r.reason, /upstream akshare failed/);
    }
  } finally {
    restoreBase(saved);
    await stub.close();
  }
});

test("SDK：riskContext 出参契约——六规则对象映射（PM 定稿）+ 黑名单口径，绝无持仓明细", async () => {
  const r = await data.riskContext();
  assert.equal(r.ok, true);
  if (r.ok) {
    // 对象映射形态（PM 15:44 定稿：按规则名 key，每项 {enabled, params}，非数组）
    assert.equal(Array.isArray(r.rules), false, "rules 必须是对象映射，不是数组");
    const names = Object.keys(r.rules).sort();
    assert.deepEqual(names, [
      "anomaly_limit",
      "anomaly_surge",
      "anomaly_volume",
      "max_monthly_trades",
      "sector_exposure",
      "single_position",
    ]);
    for (const name of names) {
      const item = r.rules[name]!;
      assert.equal(typeof item.enabled, "boolean");
      assert.equal(typeof item.params, "object");
    }
    // 黑名单口径（契约 §9）
    assert.equal(r.blacklist.st, true);
    assert.equal(r.blacklist.newStockMinDays, 120);
    assert.equal(r.blacklist.bse, true);
    // 绝无持仓明细（PM 定稿）：出参键集合必须精确
    const topKeys = Object.keys(r).sort();
    assert.deepEqual(topKeys, ["blacklist", "degraded", "ok", "rules"], "riskContext 出参不得出现持仓明细字段");
    assert.equal(r.degraded, false, "读取成功应 degraded:false");
  }
});

test("SDK：riskContext 规则不可得 → 显式降级（表缺失/库未开 ≠ 无规则，首席官定稿）", async () => {
  // listRiskRules(db = getDb()) 调用时求值：closeDb 后 getDb 抛错 → 进 data.riskContext 降级分支
  closeDb();
  const r = await data.riskContext();
  assert.equal(r.ok, false, "读不到规则必须显式降级，绝不空规则当无规则");
  if (!r.ok) {
    assert.equal(r.degraded, true);
    assert.match(r.reason, /risk_rules 规则不可得/);
  }
});

// ---------------------------------------------------------------------------
// limitUp/Down 计算用例（各板块+ST+ETF 双表）
// ---------------------------------------------------------------------------

test("SDK：limitUp/Down 股票表——主板/创业板/科创板/北交所 + ST 特档", () => {
  // 主板 ±10%（昨收 10.00 → 11.00 / 9.00）
  assert.deepEqual(limitPriceOf("SH600519", 10), { limitUpPrice: 11, limitDownPrice: 9 });
  assert.deepEqual(limitPriceOf("SZ000001", 10), { limitUpPrice: 11, limitDownPrice: 9 });
  // 主板 ST ±5%
  assert.deepEqual(limitPriceOf("SH600519", 10, { isST: true }), {
    limitUpPrice: 10.5,
    limitDownPrice: 9.5,
  });
  // 创业板（SZ30）±20%；ST 创业板无特档仍 ±20%
  assert.deepEqual(limitPriceOf("SZ300001", 10), { limitUpPrice: 12, limitDownPrice: 8 });
  assert.deepEqual(limitPriceOf("SZ300001", 10, { isST: true }), {
    limitUpPrice: 12,
    limitDownPrice: 8,
  });
  // 科创板（SH68）±20%
  assert.deepEqual(limitPriceOf("SH688001", 10), { limitUpPrice: 12, limitDownPrice: 8 });
  // 北交所（BJ）±30%
  assert.deepEqual(limitPriceOf("BJ830001", 10), { limitUpPrice: 13, limitDownPrice: 7 });
});

test("SDK：limitUp/Down ETF 表——与股票表分开选表（双创 ETF ±20%，一般 ±10%）", () => {
  // 一般 ETF ±10%（宽基：沪深300ETF）
  assert.deepEqual(limitPriceOf("SH510300", 4, { assetType: "etf", name: "沪深300ETF" }), {
    limitUpPrice: 4.4,
    limitDownPrice: 3.6,
  });
  // 名称缺失：保守按一般档（不虚造双创判定）
  assert.deepEqual(limitPriceOf("SH510300", 4, { assetType: "etf" }), {
    limitUpPrice: 4.4,
    limitDownPrice: 3.6,
  });
  // 双创 ETF ±20%（名称含关键词）
  assert.deepEqual(limitPriceOf("SH588000", 2, { assetType: "etf", name: "科创50ETF" }), {
    limitUpPrice: 2.4,
    limitDownPrice: 1.6,
  });
  assert.deepEqual(limitPriceOf("SZ159915", 2, { assetType: "etf", name: "创业板ETF" }), {
    limitUpPrice: 2.4,
    limitDownPrice: 1.6,
  });
  // 四舍五入到分：昨收 3.33，±10% → 3.663 → 3.66 / 2.997 → 3.0
  assert.deepEqual(limitPriceOf("SH510300", 3.33, { assetType: "etf" }), {
    limitUpPrice: 3.66,
    limitDownPrice: 3.0,
  });
});

test("SDK：limitUp/Down 非法入参——非正昨收/非法代码 400", () => {
  assert.throws(() => limitPriceOf("SH600519", 0), (err: Error & { status?: number }) => err.status === 400);
  assert.throws(() => limitPriceOf("SH600519", -5), (err: Error & { status?: number }) => err.status === 400);
  assert.throws(() => limitPriceOf("BAD", 10), (err: Error & { status?: number }) => err.status === 400);
});

// ---------------------------------------------------------------------------
// meta 识别规则（assetType：etf 与 fund 分开）
// ---------------------------------------------------------------------------

test("SDK：meta 识别——沪 5/深 15 开头场内 ETF 识别为 etf；沪 6/深 0/3 识别为 stock", async () => {
  insertMeta("SH510300", "沪深300ETF", "2012-05-28", 0);
  insertMeta("SZ159915", "创业板ETF", "2011-12-09", 0);
  insertMeta("SH600519", "贵州茅台", "2001-08-27", 0);
  insertMeta("SZ300750", "宁德时代", "2018-06-11", 0);
  insertMeta("SH688981", "中芯国际", "2020-07-16", 0);
  insertMeta("BJ830001", null, null, 0);

  const etf1 = await data.meta("SH510300");
  assert.ok(etf1.ok && etf1.meta.assetType === "etf" && etf1.meta.board === "main");
  const etf2 = await data.meta("SZ159915");
  assert.ok(etf2.ok && etf2.meta.assetType === "etf");
  const stock1 = await data.meta("SH600519");
  assert.ok(stock1.ok && stock1.meta.assetType === "stock" && stock1.meta.board === "main");
  const chinext = await data.meta("SZ300750");
  assert.ok(chinext.ok && chinext.meta.assetType === "stock" && chinext.meta.board === "chinext");
  const star = await data.meta("SH688981");
  assert.ok(star.ok && star.meta.board === "star");
  const bse = await data.meta("BJ830001");
  assert.ok(bse.ok && bse.meta.board === "bse" && bse.meta.assetType === "stock");
  // isST 回显
  insertMeta("SH601111", "ST航发", "2008-11-20", 1);
  const st = await data.meta("SH601111");
  assert.ok(st.ok && st.meta.isST === true);
});

test("SDK：meta 未知代码 → 404 语义显式降级（不凭代码虚造名称）", async () => {
  const r = await data.meta("SH999999");
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.notFound, true);
    assert.ok(r.degraded);
    assert.match(r.reason, /无此代码/);
  }
  // 非法代码：400
  await assert.rejects(() => data.meta("BAD_CODE"), (err: Error & { status?: number }) => err.status === 400);
});

// ---------------------------------------------------------------------------
// data.klines 按需同步 + syncError 降级语义
// ---------------------------------------------------------------------------

test("SDK：klines 本地不足时按需 sync（替身注入）+ 同步失败不炸读取", async () => {
  // 本地 0 根，替身返回 3 根 → sync 后可读 3 根
  const rows: Kline[] = [
    { date: "2026-01-05", open: 10, high: 10.2, low: 9.8, close: 10, volume: 100, source: "test" },
    { date: "2026-01-06", open: 10.1, high: 10.3, low: 10, close: 10.2, volume: 110, source: "test" },
    { date: "2026-01-07", open: 10.2, high: 10.4, low: 10, close: 10.1, volume: 120, source: "test" },
  ];
  const r = await data.klines("SH600519", { count: 3, fetchKlines: async () => rows });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.degraded, false, "同步成功应 degraded:false");
    assert.equal(r.rows.length, 3);
    assert.equal(r.rows[0]!.date, "2026-01-05");
  }

  // sync 失败（非法代码不会到这；这里用空数据源触发 502）→ 本地已有数据时降级返回 + 不虚造
  // 部分行降级分支（PM 复检定稿）：本地有行 + 同步失败 → ok:true + degraded:true + reason
  const r2 = await data.klines("SH600519", { count: 1600, fetchKlines: async () => [] });
  assert.equal(r2.ok, true, "本地有行同步失败：部分行返回（不虚造也不空手）");
  if (r2.ok) {
    assert.equal(r2.degraded, true, "同步失败必须显式 degraded:true（数据可能过期/不完整）");
    assert.match(r2.reason ?? "", /同步失败/);
    assert.equal(r2.rows.length, 3, "本地已有 3 根：同步空数据不覆盖不虚造");
  }
});

// ---------------------------------------------------------------------------
// klines 同步失败降级三分支（PM 复检定稿：部分行 degraded / 无行 ok:false / 成功 degraded:false）
// ---------------------------------------------------------------------------

test("SDK：klines 同步失败降级——本地 0 行 + 同步失败 → ok:false + degraded:true（绝不空成功）", async () => {
  // 空库：本地无行，替身空数据触发 502 → 无可用行
  const r = await data.klines("SH600519", { count: 5, fetchKlines: async () => [] });
  assert.equal(r.ok, false, "本地 0 行且同步失败：必须 ok:false，不返回空成功");
  if (!r.ok) {
    assert.equal(r.degraded, true);
    assert.equal(r.rows.length, 0);
    assert.match(r.reason, /K线数据不可得/);
    assert.match(r.reason, /同步失败/);
  }
});

test("SDK：klines 同步失败降级——本地有部分行 + 同步失败 → ok:true + degraded:true + reason", async () => {
  // 本地 2 根，请求 count=10（>本地）：触发同步，替身空数据失败 → 部分行降级返回
  insertKline("SH600519", "2026-01-05", 10, { adjFactor: 1 });
  insertKline("SH600519", "2026-01-06", 5, { adjFactor: 2 });
  const r = await data.klines("SH600519", { count: 10, fetchKlines: async () => [] });
  assert.equal(r.ok, true, "本地有行同步失败：部分行返回不虚造不空手");
  if (r.ok) {
    assert.equal(r.degraded, true, "同步失败必须显式 degraded:true（消费方据此决定数据可用性）");
    assert.match(r.reason ?? "", /同步失败.*返回本地存量/);
    assert.equal(r.rows.length, 2);
    assert.equal(r.rows[0]!.date, "2026-01-05");
  }
});

// ---------------------------------------------------------------------------
// sidecarGet 非法 env 降级（QA N4：URL 构造在 try 内）
// ---------------------------------------------------------------------------

test("SDK：sidecarGet 非法 AKSHARE_BASE_URL → 降级信封不抛 TypeError（QA N4）", async () => {
  const saved = saveBase();
  process.env.AKSHARE_BASE_URL = "not-a-valid-url";
  try {
    // 修复前：new URL 在 try 外抛 TypeError 绕过降级信封；修复后：URL 构造入 try 与网络错误同路降级
    const r = await data.limitPool("20261215");
    assert.equal(r.ok, false, "非法 env 应降级而非抛异常");
    if (!r.ok) {
      assert.equal(r.degraded, true);
      assert.ok(r.reason.length > 0);
    }
  } finally {
    restoreBase(saved);
  }
});

// （契约上界在 quant-contract.test.ts 锁定：KLINE_MAX_COUNT=1600）
