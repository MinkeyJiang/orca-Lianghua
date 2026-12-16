import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { getStoredKlines, parseAdjust, applyAdjust } from "../src/server/klines.ts";
import { runBacktest, type BacktestResult } from "../src/server/backtest.ts";
import type { KlineRow } from "../src/shared/types.ts";

beforeEach(() => {
  closeDb();
  openDb({ file: ":memory:" });
});

/** 往内存库写一根日K（可选复权因子与前复权价） */
function insertKline(
  code: string,
  date: string,
  close: number,
  opts: { adjFactor?: number; qfqPrice?: number } = {},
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
      opts.qfqPrice ?? null,
    );
}

// ---------- 迁移幂等 ----------

test("迁移：新库含 adj_factor/qfq_price 列，重复执行幂等", () => {
  const cols = (getDb().prepare("PRAGMA table_info(kline_day)").all() as { name: string }[]).map(
    (c) => c.name,
  );
  assert.ok(cols.includes("adj_factor"), "迁移后 kline_day 应有 adj_factor 列");
  assert.ok(cols.includes("qfq_price"), "迁移后 kline_day 应有 qfq_price 列");
  const version = Number(getDb().pragma("user_version", { simple: true }));
  assert.ok(version >= 2, `user_version 应 >= 2，实际 ${version}`);

  // 模拟重复启动：再开一次库（关闭后重开同 :memory: 不行，直接重复跑迁移语义）
  // —— closeDb + openDb 已在 beforeEach 覆盖"重复启动"路径；这里再显式验证：
  // 已迁移库上再次执行迁移不报错、不重复加列、user_version 不变。
  const { runMigrations } = await_import_migrations();
  runMigrations(getDb());
  const cols2 = (getDb().prepare("PRAGMA table_info(kline_day)").all() as { name: string }[]).map(
    (c) => c.name,
  );
  assert.equal(cols2.filter((c) => c === "adj_factor").length, 1, "adj_factor 不应重复添加");
  assert.equal(cols2.filter((c) => c === "qfq_price").length, 1, "qfq_price 不应重复添加");
  const version2 = Number(getDb().pragma("user_version", { simple: true }));
  assert.equal(version2, version, "user_version 不应回退或重复推进");
});

// 动态 import 的同步包装（避免顶层 await 兼容问题）
function await_import_migrations(): typeof import("../src/server/migrations.ts") {
  // tsx/node:test 环境下 ESM import 返回 Promise，但这里需要同步值；
  // 改用 require 语义不可行 —— 直接用静态 import 即可，见文件顶部。
  // 为保持同步签名，这里通过模块注册表兜底（仅测试内使用）。
  // 实际实现：顶部已静态 import，此处返回缓存的模块对象。
  return migrationsModule;
}
import * as migrationsModule from "../src/server/migrations.ts";

// ---------- adjust 参数解析 ----------

test("adjust：parseAdjust 合法与非法值", () => {
  assert.equal(parseAdjust(undefined), "none");
  assert.equal(parseAdjust(""), "none");
  assert.equal(parseAdjust("none"), "none");
  assert.equal(parseAdjust("qfq"), "qfq");
  assert.equal(parseAdjust("HF"), "hf");
  assert.equal(parseAdjust("hf"), "hf");
  assert.equal(parseAdjust("abc"), null);
  assert.equal(parseAdjust("1"), null);
  assert.equal(parseAdjust("None "), null); // 带空格视为非法（严格匹配）
});

// ---------- applyAdjust 换算（含除权日 fixture） ----------

test("adjust：qfq 换算正确（构造含除权日的序列，qfq_price 缺失时按因子现算）", () => {
  // 构造：三根K线，中间发生一次 10 送 10（因子从 1 → 2）
  // 原始价：10 / 10.2(除权日, 对应真实前收盘 20) / 10.5
  const rows: KlineRow[] = [
    mkRow("SH600519", "2026-01-01", 10, 1),
    mkRow("SH600519", "2026-01-02", 10.2, 2), // 除权日：真实价 20.4
    mkRow("SH600519", "2026-01-03", 10.5, 2), // 最新日：因子基准
  ];
  const qfq = applyAdjust(rows, "qfq");
  // 最新一根 qfq = 原始价（基准）
  assert.equal(qfq[2]!.close, 10.5);
  // 除权日 qfq = 10.2 × (2/2) = 10.2？不对 —— 除权日因子已变 2，与最新一致 → 原样
  // 真正体现复权的是除权日之前的历史：10 × (1/2) = 5
  assert.equal(qfq[0]!.close, 5);
  assert.equal(qfq[1]!.close, 10.2);
});

test("adjust：qfq_price 预计算列有值时直接使用（不按因子现算，OHLC 同比缩放）", () => {
  const rows: KlineRow[] = [
    mkRow("SH600519", "2026-01-01", 10, 1, 4.9),
    mkRow("SH600519", "2026-01-02", 10.2, 2, 10.1),
    mkRow("SH600519", "2026-01-03", 10.5, 2, null),
  ];
  const qfq = applyAdjust(rows, "qfq");
  // 缓存命中：close = qfq_price，且 OHLC 同比缩放（ratio = 4.9/10 = 0.49）
  assert.equal(qfq[0]!.close, 4.9); // 不用 10×(1/2)=5
  assert.equal(qfq[0]!.open, 4.9); // open × 0.49
  assert.ok(Math.abs(qfq[0]!.high - 4.998) < 1e-9); // 10×1.02×0.49
  assert.ok(Math.abs(qfq[0]!.low - 4.802) < 1e-9); // 10×0.98×0.49
  assert.equal(qfq[1]!.close, 10.1);
  assert.equal(qfq[2]!.close, 10.5); // 无预计算值且因子=最新因子 → 原样
});

test("adjust：hf 后复权 OHLC 同比缩放；none 原样返回", () => {
  const rows: KlineRow[] = [
    mkRow("SH600519", "2026-01-01", 10, 1),
    mkRow("SH600519", "2026-01-02", 10.2, 2),
    mkRow("SH600519", "2026-01-03", 10.5, 2),
  ];
  const hf = applyAdjust(rows, "hf");
  assert.equal(hf[0]!.close, 10);
  assert.equal(hf[1]!.close, 20.4);
  assert.equal(hf[2]!.close, 21);
  // 复验④：OHLC 全字段同比缩放，除权日 high = 10.2×1.02×2 = 20.808，low = 10.2×0.98×2 = 19.992
  assert.equal(hf[1]!.open, 20.4);
  assert.equal(hf[1]!.high, 20.808);
  assert.equal(hf[1]!.low, 19.992);

  const none = applyAdjust(rows, "none");
  assert.deepEqual(
    none.map((r) => r.close),
    [10, 10.2, 10.5],
  );
  // 原样：返回同一引用（none 不复制）
  assert.equal(none, rows);
});

test("adjust：无因子数据时 qfq/hf 原样返回（不误乘）", () => {
  const rows: KlineRow[] = [
    mkRow("SH600519", "2026-01-01", 10, null),
    mkRow("SH600519", "2026-01-02", 10.2, null),
  ];
  assert.deepEqual(
    applyAdjust(rows, "qfq").map((r) => r.close),
    [10, 10.2],
  );
  assert.deepEqual(
    applyAdjust(rows, "hf").map((r) => r.close),
    [10, 10.2],
  );
});

function mkRow(
  code: string,
  date: string,
  close: number,
  adjFactor: number | null,
  qfqPrice: number | null = null,
): KlineRow {
  return {
    code,
    date,
    open: close,
    high: close * 1.02,
    low: close * 0.98,
    close,
    volume: 10000,
    source: "test",
    updatedAt: "2026-01-01T00:00:00Z",
    adjFactor,
    qfqPrice,
  };
}

// ---------- 复验④：OHLC 一致性 ----------

test("adjust：qfq 现算时 OHLC 全字段同比缩放（蜡烛自洽，复验④）", () => {
  // 除权日因子 2，最新因子 2 → ratio 1；历史日 ratio = 1/2 = 0.5
  const rows: KlineRow[] = [
    mkRow("SH600519", "2026-01-01", 10, 1),
    mkRow("SH600519", "2026-01-02", 10.2, 2),
  ];
  const qfq = applyAdjust(rows, "qfq");
  const r0 = qfq[0]!;
  // 全部 × 0.5：open=high×0.98 低点等比例，蜡烛不自相矛盾
  assert.equal(r0.close, 5);
  assert.equal(r0.open, 5);
  assert.ok(Math.abs(r0.high - 5.1) < 1e-9);
  assert.ok(Math.abs(r0.low - 4.9) < 1e-9);
  assert.ok(r0.high >= r0.open && r0.high >= r0.close && r0.low <= r0.open && r0.low <= r0.close);
  // 无因子的行不动（除权日 ratio=1 原样）
  assert.equal(qfq[1]!.close, 10.2);
  assert.equal(qfq[1]!.high, 10.2 * 1.02);
});

// ---------- 存储层：adjustFactor/qfqPrice 读出 ----------

test("日K：getStoredKlines 读出 adjFactor/qfqPrice", () => {
  insertKline("SH600519", "2026-01-01", 10, { adjFactor: 1.5, qfqPrice: 6.66 });
  insertKline("SH600519", "2026-01-02", 10.5);
  const rows = getStoredKlines("SH600519");
  assert.equal(rows[0]!.adjFactor, 1.5);
  assert.equal(rows[0]!.qfqPrice, 6.66);
  assert.equal(rows[1]!.adjFactor, null);
  assert.equal(rows[1]!.qfqPrice, null);
});

// ---------- 回测跨除权日 ----------

test("回测：跨除权日收益正确（qfq_price 消去除权跳空，不把除权当亏损）", () => {
  // 场景：买入后发生 10 送 10 除权（真实价 20 → 10），用原始 close 回测会把除权当腰斩；
  // 用 qfq_price（连续序列）后，收益应接近 0（扣费用微亏/微盈），绝不应是 -50% 级别。
  // qfq 序列（连续）：19 / 19.5 / 19.8（对应原始 19 / 9.75 / 9.9，因子 1→2）
  const rows: KlineRow[] = [
    mkRow("SH600519", "2026-01-01", 19, 1, 19),
    mkRow("SH600519", "2026-01-02", 9.75, 2, 19.5), // 除权日：原始 9.75 = 真实 19.5
    mkRow("SH600519", "2026-01-03", 9.9, 2, 19.8),
    mkRow("SH600519", "2026-01-04", 9.8, 2, 19.6),
    mkRow("SH600519", "2026-01-05", 9.85, 2, 19.7),
    mkRow("SH600519", "2026-01-06", 9.9, 2, 19.8),
  ];
  const result = runBacktest(rows, {
    code: "SH600519",
    strategy: "ma_cross",
    initialCapital: 100000,
    positionPct: 0.5,
  });
  // 关键断言：buy-hold 收益用 qfq 序列，应接近 19.8/19-1 ≈ +4.2%，而不是 (9.9/19-1) ≈ -47.9%
  assert.ok(
    Math.abs(result.buyHoldReturnPercent - 4.21) < 0.5,
    `buyHoldReturnPercent=${result.buyHoldReturnPercent} 应接近 +4.21%（qfq 连续序列）`,
  );
  // 最大回撤不应出现 -50% 级别的除权跳空
  assert.ok(result.maxDrawdownPercent < 10, `maxDrawdownPercent=${result.maxDrawdownPercent} 不应把除权当腰斩`);
});

test("回测：无 qfq_price 时回退 close（既有语义不回退）", () => {
  // 无复权信息的普通序列：价格连续上行，买入持有应为正收益（与改动前一致）
  const rows: KlineRow[] = [];
  let price = 10;
  for (let i = 0; i < 30; i++) {
    price *= 1.01;
    rows.push(mkRow("SH510500", `2026-01-${String(i + 1).padStart(2, "0")}`, price, null, null));
  }
  const result: BacktestResult = runBacktest(rows, {
    code: "SH510500",
    strategy: "ma_cross",
    initialCapital: 100000,
  });
  assert.ok(result.buyHoldReturnPercent > 0, "上行序列 buy-hold 应为正收益（close 回退路径）");
  assert.ok(result.finalEquity > 0);
});

// ---------- 复验①：持仓完整跨除权日（10 送 10）的收益口径 ----------

test("回测：持仓跨除权日（10送10）后卖出，收益/回撤/已实现盈亏均非 -50% 级别（复验①）", () => {
  // 场景：前期横盘（qfq=10）→ MA3 上穿 MA5 金叉 → 次日开盘买入；
  // 买入次日发生 10 送 10 除权（原始价 20→10 腰斩，qfq 连续），持仓跨过后死叉卖出。
  // 约定：除权前 factor=1（原始价 = 2×qfq），除权起 factor=2（原始价 = qfq），
  // qfqPrice = 该日 qfq close。adjOpen = open × qfqPrice/close = qfq 口径开盘价。
  // 旧实现（原始价口径）会在除权日把权益腰斩；新实现全程 qfq 口径，收益接近 0。
  const qfqCloses = [10, 10, 10, 10, 10, 10, 10, 10.4, 10.2, 10.0, 9.8, 9.9, 9.8];
  // qfq 口径开盘价（买入日 idx8 open=10.3，卖出日 idx11 open=9.85）
  const qfqOpens = [10, 10, 10, 10, 10, 10, 10, 10, 10.3, 10.2, 10.0, 9.85, 9.85];
  const rows: KlineRow[] = qfqCloses.map((cq, i) => {
    const preDiv = i <= 7; // idx8 起除权（factor 1 → 2）
    const k = preDiv ? 2 : 1; // 原始价 = qfq × k（除权前 10送10 使原始价翻倍基准）
    const co = qfqOpens[i]!;
    return {
      code: "SH600519",
      date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
      open: co * k,
      high: Math.max(cq, co) * 1.01 * k,
      low: Math.min(cq, co) * 0.99 * k,
      close: cq * k,
      volume: 10000,
      source: "test",
      updatedAt: "2026-01-01T00:00:00Z",
      adjFactor: preDiv ? 1 : 2,
      qfqPrice: cq,
    };
  });
  const result = runBacktest(rows, {
    code: "SH600519",
    strategy: "ma_cross",
    initialCapital: 1000000,
    fast: 3,
    slow: 5,
  });
  const buys = result.trades.filter((t) => t.action === "buy");
  const sells = result.trades.filter((t) => t.action === "sell");
  assert.ok(buys.length >= 1, `应有买入：${result.trades.map((t) => `${t.date} ${t.action}`).join(",")}`);
  assert.ok(sells.length >= 1, "应有卖出（完整跨除权回合）");
  // 成交价应在 qfq 口径（~10），旧实现在买入日用原始价 20.6、卖出日 9.85
  assert.ok(buys[0]!.price > 8 && buys[0]!.price < 12, `买入价 ${buys[0]!.price} 应为 qfq 口径（~10.3）`);
  assert.ok(sells[0]!.price > 8 && sells[0]!.price < 12, `卖出价 ${sells[0]!.price} 应为 qfq 口径（~9.85）`);
  // 已实现盈亏：买入~10.3 卖出~9.85，小幅亏损（含费用），绝非 -50% 级别（旧实现约 -26 万）
  const pnl = sells[0]!.realizedPnl!;
  assert.ok(pnl > -50000, `realizedPnl=${pnl} 不应把除权当巨亏`);
  // 总收益与最大回撤都不应是 -50%/-25% 级别（旧实现回撤约 -25%）
  assert.ok(result.totalReturnPercent > -10, `totalReturnPercent=${result.totalReturnPercent} 不应把除权当腰斩`);
  assert.ok(result.maxDrawdownPercent < 10, `maxDrawdownPercent=${result.maxDrawdownPercent} 不应把除权当腰斩`);
  // 胜率统计不被除权污染：本回合完整平仓应计入
  assert.ok(result.closedTrades >= 1, "本回合应计入 closedTrades");
});

test("回测：breakout 高点窗口用复权后 high（复验②，语义不回退）", () => {
  // 构造：前 20 根 qfq close=10、high=10.5；idx20 close=10.3（> 收盘高点 10，但 < 复权高点 10.5）
  // → 按原语义（突破 20 日最高价）不买入；若错误地用收盘价窗口则会误买。
  // idx21 close=10.6 > 10.5 → 信号，idx22 开盘成交。
  const rows: KlineRow[] = [];
  for (let i = 0; i < 23; i++) {
    const qfqClose = i === 20 ? 10.3 : i === 21 ? 10.6 : 10;
    const qfqHigh = i <= 19 ? 10.5 : qfqClose;
    rows.push({
      code: "SH600519",
      date: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
      open: qfqClose,
      high: qfqHigh,
      low: qfqClose * 0.99,
      close: qfqClose,
      volume: 10000,
      source: "test",
      updatedAt: "2026-01-01T00:00:00Z",
      adjFactor: 1,
      qfqPrice: qfqClose,
    });
  }
  const result = runBacktest(rows, { code: "SH600519", strategy: "breakout", initialCapital: 1000000, lookback: 20 });
  const buys = result.trades.filter((t) => t.action === "buy");
  assert.equal(buys.length, 1, `复权后 high 窗口：idx20 close=10.3（<10.5）不买、idx21 close=10.6（>10.5）买，实际 buys=${buys.length}`);
  assert.equal(buys[0]!.date, new Date(Date.UTC(2026, 0, 23)).toISOString().slice(0, 10));
});

// ---------- HTTP API：adjust 参数 ----------

test("API：GET /api/klines/:code?adjust 非法值返回 400", async () => {
  const { createApp } = await import("../src/server/index.ts");
  const { getStoredKlines: _gk } = await import("../src/server/klines.ts");
  // 注入假 syncKlines 避免联网
  const app = createApp({
    syncKlines: async (code: string) => ({
      code,
      fetched: 0,
      inserted: 0,
      updated: 0,
      latestDate: null,
      rangeStart: null,
      rangeEnd: null,
    }),
  });
  insertKline("SH600519", "2026-01-01", 10, { adjFactor: 1 });
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr && typeof addr === "object" ? addr.port : 0}`;
  try {
    const bad = await fetch(`${base}/api/klines/SH600519?adjust=weird`);
    assert.equal(bad.status, 400);
    const body = await bad.json();
    assert.ok(String(body.error).includes("adjust"));

    const ok = await fetch(`${base}/api/klines/SH600519?adjust=qfq`);
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.adjust, "qfq");

    const okNone = await fetch(`${base}/api/klines/SH600519`);
    assert.equal(okNone.status, 200);
    const noneBody = await okNone.json();
    assert.equal(noneBody.adjust, "none"); // 默认 none
    assert.equal(noneBody.rows[0].close, 10); // 原样
  } finally {
    server.close();
    closeDb();
  }
});

test("API：GET /api/klines/:code?adjust=hf 后复权换算正确", async () => {
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp({
    syncKlines: async (code: string) => ({
      code,
      fetched: 0,
      inserted: 0,
      updated: 0,
      latestDate: null,
      rangeStart: null,
      rangeEnd: null,
    }),
  });
  insertKline("SH600519", "2026-01-01", 10, { adjFactor: 1 });
  insertKline("SH600519", "2026-01-02", 10.2, { adjFactor: 2 });
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr && typeof addr === "object" ? addr.port : 0}`;
  try {
    const res = await fetch(`${base}/api/klines/SH600519?adjust=hf`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.adjust, "hf");
    assert.equal(body.rows[0].close, 10); // 10 × 1
    assert.equal(body.rows[1].close, 20.4); // 10.2 × 2
    // 复验④：OHLC 同比
    assert.equal(body.rows[1].high, 20.808);
  } finally {
    server.close();
    closeDb();
  }
});

// ---------- 复验③：AKSHARE_FIXTURE_FILE 真实读文件路径 ----------

test("akshare：AKSHARE_FIXTURE_FILE 真实读取 JSON（复验③，ESM 下不再 require 报错）", async () => {
  const os = await import("node:os");
  const fsp = await import("node:fs/promises");
  const path2 = await import("node:path");
  const { createAkshareClient } = await import("../src/server/akshare.ts");

  // 写临时 JSON fixture
  const dir = await fsp.mkdtemp(path2.join(os.tmpdir(), "akshare-fixture-"));
  const file = path2.join(dir, "factors.json");
  const fixture = [
    { code: "SH600519", date: "2026-01-01", adjFactor: 1 },
    { code: "SH600519", date: "2026-01-02", adjFactor: 2, qfqPrice: 10.1 },
    { code: "SZ000651", date: "2026-01-02", adjFactor: 1.5 }, // 其他 code，应被过滤
    { code: "BAD", date: "x", adjFactor: "NaN" }, // 脏行应被丢弃
  ];
  await fsp.writeFile(file, JSON.stringify(fixture), "utf8");

  const prev = process.env.AKSHARE_FIXTURE_FILE;
  process.env.AKSHARE_FIXTURE_FILE = file;
  try {
    const client = createAkshareClient(); // 不注入 fetchFactor，走 fixture 路径
    const r = await client.fetchFactor("SH600519");
    assert.equal(r.ok, true, `应成功解析 fixture，实际 reason=${r.ok ? "" : r.reason}`);
    if (r.ok) {
      assert.equal(r.records.length, 2, `应只含 SH600519 的 2 条，实际 ${r.records.length}`);
      assert.equal(r.records[0]!.adjFactor, 1);
      assert.equal(r.records[1]!.adjFactor, 2);
      assert.equal(r.records[1]!.qfqPrice, 10.1);
    }
    assert.equal(client.lastDegraded(), false);

    // 不存在的 code：fixture 正常但过滤后为空，仍是 ok=true + 空数组
    const r2 = await client.fetchFactor("SZ999999");
    assert.equal(r2.ok, true);
    if (r2.ok) assert.equal(r2.records.length, 0);

    // 文件不存在：降级不抛出
    process.env.AKSHARE_FIXTURE_FILE = path2.join(dir, "missing.json");
    const r3 = await client.fetchFactor("SH600519");
    assert.equal(r3.ok, false);
    assert.equal(r3.degraded, true);
    assert.ok(r3.reason.includes("fixture 读取失败"));
    assert.equal(client.lastDegraded(), true);
  } finally {
    // 恢复 env
    if (prev === undefined) delete process.env.AKSHARE_FIXTURE_FILE;
    else process.env.AKSHARE_FIXTURE_FILE = prev;
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
