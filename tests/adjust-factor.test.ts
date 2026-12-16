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

test("adjust：qfq_price 预计算列有值时直接使用（不按因子现算）", () => {
  const rows: KlineRow[] = [
    mkRow("SH600519", "2026-01-01", 10, 1, 4.9),
    mkRow("SH600519", "2026-01-02", 10.2, 2, 10.1),
    mkRow("SH600519", "2026-01-03", 10.5, 2, null),
  ];
  const qfq = applyAdjust(rows, "qfq");
  assert.equal(qfq[0]!.close, 4.9); // 直接用 qfq_price，不用 10×(1/2)=5
  assert.equal(qfq[1]!.close, 10.1);
  assert.equal(qfq[2]!.close, 10.5); // 无预计算值且因子=最新因子 → 原样
});

test("adjust：hf 后复权 = close × adj_factor；none 原样返回", () => {
  const rows: KlineRow[] = [
    mkRow("SH600519", "2026-01-01", 10, 1),
    mkRow("SH600519", "2026-01-02", 10.2, 2),
    mkRow("SH600519", "2026-01-03", 10.5, 2),
  ];
  const hf = applyAdjust(rows, "hf");
  assert.equal(hf[0]!.close, 10);
  assert.equal(hf[1]!.close, 20.4);
  assert.equal(hf[2]!.close, 21);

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
  } finally {
    server.close();
    closeDb();
  }
});
