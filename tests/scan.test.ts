/**
 * 盘后全市场扫描流水线测试（v2阶段2批2a）
 * - fixture 数据端到端（stock_meta 注入 + 合成行情 → 扫描 → scan_results 断言）
 * - 过滤链（ST 剔除 / 次新剔除）
 * - 幂等重跑（同 date 跑两次结果不重复）
 * - 定时触发的交易日判定逻辑（mock 时钟）
 * - 交易日历（批2c 收尾：mock fetchTradeDates 注入 → 日历判定/节假日/降级回退/进程缓存）
 * - API 三个端点（POST /api/scan/run、GET /api/scan/results、404/400 路径）
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";
import {
  runScan,
  getScanResults,
  filterStock,
  isTradingDay,
  shouldTriggerScheduledScan,
  enabledStrategies,
  loadStockMetaFromFixture,
  refreshTradeCalendar,
  resetTradeCalendarForTest,
  TRADE_CALENDAR_TTL_MS,
  TRADE_CALENDAR_RETRY_MS,
  DEFAULT_STRATEGIES,
  NEW_STOCK_MIN_DAYS,
} from "../src/server/scan.ts";
import type { StockMeta } from "../src/server/scan.ts";
import { httpFetchTradeDates, normalizeTradeDates } from "../src/server/akshare.ts";

// ---------- 工具 ----------

/** 写临时 stock_meta fixture，返回文件路径（AKSHARE_META_FILE 注入约定） */
function writeMetaFixture(metas: StockMeta[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-meta-"));
  const file = path.join(dir, "meta.json");
  fs.writeFileSync(file, JSON.stringify(metas), "utf8");
  return file;
}

/**
 * 合成显式价格序列（确定性）：每日 open=high=close=c，low=c*0.995；日期连续、末日= endDate（默认 T0）。
 * 平坦 20 根后接 5 根上行/下行，可使 ma_cross 金叉/死叉与 breakout 突破恰好落在末日（扫描日）。
 */
function seedSeries(code: string, closes: number[], endDate: string = T0): void {
  const ins = getDb().prepare(
    `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(code, date) DO UPDATE SET
       open = excluded.open, high = excluded.high, low = excluded.low,
       close = excluded.close, volume = excluded.volume`,
  );
  const end = Date.parse(`${endDate}T00:00:00Z`);
  const start = end - (closes.length - 1) * 86400000;
  const tx = getDb().transaction(() => {
    closes.forEach((c, i) => {
      const date = new Date(start + i * 86400000).toISOString().slice(0, 10);
      ins.run(code, date, c, c, c * 0.995, c, 10000, "test", "2026-01-01T00:00:00Z");
    });
  });
  tx();
}

/** 上升序列：20 根平坦 10 + 1 根上行 10.5 → 末日（仅末日）金叉 + 突破 20 日新高 */
const RISING = [...Array(20).fill(10), 10.5];
/** 下跌序列：20 根平坦 10 + 1 根下行 9.5 → 末日收盘 < MA20（breakout 离场）+ 死叉 */
const FALLING = [...Array(20).fill(10), 9.5];

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

const T0 = "2026-12-16"; // 测试基准日（北京时间今天由调用方注入，避免挂钟漂移）

// ---------- 迁移 ----------

test("scan：迁移 v3 建 stock_meta/scan_results 表与索引", () => {
  freshDb();
  const db = getDb();
  assert.ok(Number(db.pragma("user_version", { simple: true })) >= 3);
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('stock_meta','scan_results')")
    .all() as { name: string }[];
  assert.deepEqual(
    tables.map((t) => t.name).sort(),
    ["scan_results", "stock_meta"],
  );
  const idx = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_scan_results_date_strategy'")
    .get();
  assert.ok(idx, "应存在 idx_scan_results_date_strategy 索引");
  const cols = (db.prepare("PRAGMA table_info(scan_results)").all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(cols, ["id", "date", "strategy", "code", "signal_json", "created_at"]);
  closeDb();
});

test("scan：TARGET_SCHEMA_VERSION 递增到 3 且重复迁移幂等", () => {
  assert.ok(TARGET_SCHEMA_VERSION >= 3);
  freshDb();
  const db = getDb();
  runMigrations(db); // 重复执行不报错
  assert.equal(Number(db.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
  closeDb();
});

// ---------- fixture 注入 ----------

test("scan：stock_meta fixture 注入（AKSHARE_META_FILE 约定）解析与容错", () => {
  const file = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
    { code: "SZ000001", name: "平安银行", list_date: "1991-04-03", is_st: 1 },
    { code: "SH603999", name: null, list_date: null, is_st: 0 }, // 缺字段容忍
  ]);
  const metas = loadStockMetaFromFixture(file);
  assert.equal(metas.length, 3);
  assert.equal(metas[0]!.name, "贵州茅台");
  assert.equal(metas[1]!.is_st, 1);
  assert.equal(metas[2]!.name, null);

  // 非法结构抛错
  const bad = path.join(path.dirname(file), "bad.json");
  fs.writeFileSync(bad, JSON.stringify({ nope: true }), "utf8");
  assert.throws(() => loadStockMetaFromFixture(bad), /结构不符/);
});

// ---------- 过滤链 ----------

test("scan：过滤链 —— ST 剔除", () => {
  const r1 = filterStock({ code: "SZ000001", name: "xx", list_date: "2000-01-01", is_st: 1 }, T0);
  assert.equal(r1, "ST剔除");
});

test("scan：过滤链 —— 次新剔除（list_date 距今 < 120 自然日）", () => {
  const recent = new Date(Date.parse(`${T0}T00:00:00Z`) - (NEW_STOCK_MIN_DAYS - 1) * 86400000)
    .toISOString()
    .slice(0, 10);
  const old = new Date(Date.parse(`${T0}T00:00:00Z`) - (NEW_STOCK_MIN_DAYS + 1) * 86400000)
    .toISOString()
    .slice(0, 10);
  assert.equal(filterStock({ code: "SH688001", name: "x", list_date: recent, is_st: 0 }, T0), "次新剔除（上市不足120自然日）");
  assert.equal(filterStock({ code: "SH600519", name: "x", list_date: old, is_st: 0 }, T0), null);
  // 无 list_date：不剔除（停牌股无行情自然无信号）
  assert.equal(filterStock({ code: "SH600519", name: "x", list_date: null, is_st: 0 }, T0), null);
});

// ---------- 端到端 ----------

test("scan：端到端 —— fixture 注入 + 合成行情 → 扫描 → scan_results 断言", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
    { code: "SZ000001", name: "平安银行", list_date: "1991-04-03", is_st: 0 },
  ]);
  try {
    // 末日（T0）恰好金叉 + 突破 20 日新高；下跌股末日死叉/跌破均线
    seedSeries("SH600519", RISING);
    seedSeries("SZ000001", FALLING);
    const summary = runScan({ date: T0, log: false });
    assert.equal(summary.date, T0);
    assert.equal(summary.universe, 2);
    assert.equal(summary.scanned, 2);
    assert.deepEqual(summary.strategies, ["ma_cross", "breakout"]);

    const rows = getScanResults(T0);
    assert.ok(rows.length >= 1, "至少应有信号落库");
    for (const r of rows) {
      assert.ok(["ma_cross", "breakout"].includes(r.strategy));
      assert.ok(["SH600519", "SZ000001"].includes(r.code));
      assert.ok(["buy", "exit"].includes(r.signal.type));
      assert.equal(r.date, T0);
      assert.ok(r.createdAt);
    }
    // 上升序列：末日 MA5 上穿 MA20 → 金叉买入
    const maCross = rows.filter((r) => r.strategy === "ma_cross" && r.code === "SH600519");
    assert.ok(maCross.length >= 1, "上升序列末日应触发金叉买入信号");
    assert.equal(maCross[0]!.signal.type, "buy");
    // breakout：末日收盘 10.5 > 前 20 日最高 10 → 突破买入
    const bo = rows.filter((r) => r.strategy === "breakout" && r.code === "SH600519");
    assert.ok(bo.length >= 1, "上升序列应触发突破买入信号");
    assert.equal(bo[0]!.signal.type, "buy");
    // 下跌序列可能触发 exit 信号（死叉/跌破均线），只断言结构合法即可
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("scan：停牌股无行情自然无信号（不报错不落库）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600000", name: "停牌股", list_date: "2000-01-01", is_st: 0 },
  ]);
  try {
    const summary = runScan({ date: T0, log: false });
    assert.equal(summary.scanned, 1);
    assert.equal(summary.signals, 0);
    assert.equal(getScanResults(T0).length, 0);
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- 过滤链端到端 ----------

test("scan：端到端过滤 —— ST 与次新股被剔除，仅余正常股", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "正常", list_date: "2001-08-27", is_st: 0 },
    { code: "SZ000001", name: "ST股", list_date: "1995-01-01", is_st: 1 },
    { code: "SH688001", name: "次新", list_date: "2026-12-01", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    const summary = runScan({ date: T0, log: false });
    assert.equal(summary.universe, 3);
    assert.equal(summary.scanned, 1, "只余 1 只正常股参与扫描");
    assert.equal(summary.filtered["ST剔除"], 1);
    assert.equal(summary.filtered["次新剔除（上市不足120自然日）"], 1);
    const rows = getScanResults(T0);
    assert.ok(rows.length >= 1);
    assert.ok(rows.every((r) => r.code === "SH600519"), "结果只含未过滤股票");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- 幂等重跑 ----------

test("scan：幂等重跑 —— 同 date 跑两次结果不重复", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    const s1 = runScan({ date: T0, log: false });
    const first = getScanResults(T0);
    assert.ok(first.length >= 1);
    const s2 = runScan({ date: T0, log: false });
    const second = getScanResults(T0);
    assert.equal(first.length, second.length, "重跑后行数不变（先删后插）");
    assert.equal(s1.signals, s2.signals);
    // id 应为新分配（先删后插），但 (date, strategy, code, type) 组合唯一
    const key = (r: { strategy: string; code: string }) => `${r.strategy}|${r.code}`;
    const uniq = new Set(second.map(key));
    assert.equal(uniq.size, second.length, "(strategy, code) 组合不重复");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("scan：不同 date 互不干扰", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    // 12-15 与 12-16 各有一根触发K线：两天各自扫描互不干扰。
    // 12-15 的触发K线（19 平 + 10.5）+ 12-16 追加一根 10.6 → 12-15 扫描时窗口止于 12-15（金叉/突破已触发），
    // 12-16 扫描时用完整序列；两天的结果各自独立写入，先跑哪天都不影响另一天。
    seedSeries("SH600519", [...Array(19).fill(10), 10.5], "2026-12-15");
    seedSeries("SH600519", [...Array(20).fill(10), 10.5, 10.6], T0);
    runScan({ date: "2026-12-15", log: false });
    runScan({ date: T0, log: false });
    assert.ok(getScanResults("2026-12-15").length >= 1, "12-15 应有信号");
    assert.ok(getScanResults(T0).length >= 1, "12-16 应有信号");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- 策略启用清单 ----------

test("scan：strategies 表为空/不存在时回退内置默认策略集", () => {
  freshDb();
  assert.deepEqual(enabledStrategies(getDb()), DEFAULT_STRATEGIES);
  assert.deepEqual(DEFAULT_STRATEGIES, ["ma_cross", "breakout"]);
  // strategies 表存在且有行：以表为准（未知策略名忽略；全未知回退默认）
  // （批2c 起 strategies 表由迁移 v4 自动建并 seed，此处直接清空后注入测试行；
  //   created_at/updated_at 为 NOT NULL，注入时补齐）
  const db = getDb();
  const now = new Date().toISOString();
  const ins = db.prepare(
    "INSERT INTO strategies (name, enabled, params_json, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)",
  );
  db.prepare("DELETE FROM strategies").run();
  ins.run("ma_cross", 1, now, now);
  ins.run("unknown_x", 1, now, now);
  assert.deepEqual(enabledStrategies(db), ["ma_cross"]);
  db.prepare("DELETE FROM strategies").run();
  ins.run("nope", 1, now, now);
  assert.deepEqual(enabledStrategies(db), DEFAULT_STRATEGIES, "全未知策略名回退默认");
  closeDb();
});

// ---------- 定时触发判定 ----------

test("scan：交易日判定 —— 周末为非交易日", () => {
  // 2026-12-12 周六 12:00 北京时间 = 04:00 UTC
  const sat = new Date("2026-12-12T04:00:00Z");
  const sun = new Date("2026-12-13T04:00:00Z");
  const fri = new Date("2026-12-11T04:00:00Z");
  assert.equal(isTradingDay(sat), false);
  assert.equal(isTradingDay(sun), false);
  assert.equal(isTradingDay(fri), true);
});

test("scan：shouldTriggerScheduledScan —— mock 时钟判定 15:30 前后", () => {
  freshDb();
  // 2026-12-16 周三。北京 14:00 = UTC 06:00（未过 15:30 → false）
  const before = new Date("2026-12-16T06:00:00Z");
  // 北京 15:31 = UTC 07:31（已过 → true，库中无当天结果）
  const after = new Date("2026-12-16T07:31:00Z");
  assert.equal(shouldTriggerScheduledScan(before, getDb(), "2026-12-16"), false);
  assert.equal(shouldTriggerScheduledScan(after, getDb(), "2026-12-16"), true);
  // 已跑过当天 → false
  getDb()
    .prepare(
      "INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES ('2026-12-16','ma_cross','SH600519','{}','2026-12-16T08:00:00Z')",
    )
    .run();
  assert.equal(shouldTriggerScheduledScan(after, getDb(), "2026-12-16"), false);
  // 周末（周六 15:31 北京）→ false
  const satAfter = new Date("2026-12-12T07:31:00Z");
  assert.equal(shouldTriggerScheduledScan(satAfter, getDb(), "2026-12-12"), false);
  closeDb();
});

// ---------- 交易日历（批2c 收尾：侧车 trade_dates 接入，mock fetchTradeDates 注入） ----------

/** 由北京时间日期+时刻构造注入时钟（isTradingDay 按北京时间口径折算） */
function bjDate(dateStr: string, hhmm = "16:00"): Date {
  return new Date(`${dateStr}T${hhmm}:00+08:00`);
}

test("calendar：日历含当日（北京时间）→ 交易日", async () => {
  resetTradeCalendarForTest();
  try {
    const st = await refreshTradeCalendar({
      fetcher: async () => ({ ok: true, degraded: false, tradeDates: ["2026-12-15", "2026-12-16", "2026-12-17"] }),
    });
    assert.equal(st.degraded, false);
    assert.deepEqual(st.dates ? [...st.dates].sort() : [], ["2026-12-15", "2026-12-16", "2026-12-17"]);
    assert.equal(isTradingDay(bjDate("2026-12-16")), true, "日历含当日 → 交易日");
    // 北京时间跨日边界：UTC 2026-12-15T17:00Z = 北京 12-16 01:00 → 按北京日期判定
    assert.equal(isTradingDay(new Date("2026-12-15T17:00:00Z")), true);
    // UTC 2026-12-16T16:00Z = 北京 12-17 00:00 → 12-17 亦在日历 → 交易日
    assert.equal(isTradingDay(new Date("2026-12-16T16:00:00Z")), true);
  } finally {
    resetTradeCalendarForTest();
  }
});

test("calendar：日历不含当日（法定节假日）→ 非交易日，节假日不触发定时扫描", async () => {
  resetTradeCalendarForTest();
  freshDb();
  try {
    // 2026-12-16 周三模拟节假日（日历跳过），12-15/12-17 正常交易日
    await refreshTradeCalendar({
      fetcher: async () => ({ ok: true, degraded: false, tradeDates: ["2026-12-15", "2026-12-17"] }),
    });
    assert.equal(isTradingDay(bjDate("2026-12-16")), false, "工作日但不在日历 → 非交易日");
    assert.equal(isTradingDay(bjDate("2026-12-15")), true);
    // 定时判定端到端：已过 15:30、当天未跑过，但节假日 → 不触发
    const after = new Date("2026-12-16T07:31:00Z"); // 北京 15:31
    assert.equal(shouldTriggerScheduledScan(after, getDb(), "2026-12-16"), false);
  } finally {
    resetTradeCalendarForTest();
    closeDb();
  }
});

test("calendar：侧车降级 → 回退周一~五口径（不抛）", async () => {
  resetTradeCalendarForTest();
  try {
    const st = await refreshTradeCalendar({
      fetcher: async () => ({ ok: false, degraded: true, reason: "侧车不可达" }),
    });
    assert.equal(st.dates, null);
    assert.equal(st.degraded, true);
    assert.ok(st.reason);
    assert.equal(isTradingDay(bjDate("2026-12-11")), true, "周五照常为交易日");
    assert.equal(isTradingDay(bjDate("2026-12-12")), false, "周六照常为非交易日");
    // 回退口径不识别节假日：2026-10-01 周四按周一~五视为交易日（降级行为如实断言）
    assert.equal(isTradingDay(bjDate("2026-10-01")), true);
    // 侧车 200 但空日历：同样视为降级回退（避免把所有日子判成非交易日）
    const st2 = await refreshTradeCalendar({
      fetcher: async () => ({ ok: true, degraded: false, tradeDates: [] }),
      force: true,
    });
    assert.equal(st2.dates, null);
    assert.equal(st2.degraded, true);
  } finally {
    resetTradeCalendarForTest();
  }
});

test("calendar：缓存生效 —— TTL 内/在途并发/降级重试间隔内只拉一次", async () => {
  resetTradeCalendarForTest();
  try {
    let calls = 0;
    const fetcher = async (): Promise<{ ok: true; degraded: false; tradeDates: string[] }> => {
      calls += 1;
      return { ok: true, degraded: false, tradeDates: ["2026-12-16"] };
    };
    const t0 = 1_000_000;
    await refreshTradeCalendar({ fetcher, now: t0 });
    await refreshTradeCalendar({ fetcher, now: t0 + 3600_000 }); // TTL 内：不重拉
    isTradingDay(bjDate("2026-12-16")); // 读缓存判定，不触发拉取
    assert.equal(calls, 1, "TTL 内多次调用只应拉取一次");
    await refreshTradeCalendar({ fetcher, now: t0 + TRADE_CALENDAR_TTL_MS + 1 }); // 过期后才重拉
    assert.equal(calls, 2, "TTL 过期后重新拉取");

    // 并发在途去重：同一时刻只打一次侧车
    resetTradeCalendarForTest();
    await Promise.all([
      refreshTradeCalendar({ fetcher, now: t0, force: true }),
      refreshTradeCalendar({ fetcher, now: t0, force: true }),
    ]);
    assert.equal(calls, 3, "并发调用复用在途请求（含此前两次共 3 次）");

    // 降级后重试间隔内不重复尝试，间隔过后才重试
    resetTradeCalendarForTest();
    let badCalls = 0;
    const badFetcher = async (): Promise<{ ok: false; degraded: true; reason: string }> => {
      badCalls += 1;
      return { ok: false, degraded: true, reason: "down" };
    };
    await refreshTradeCalendar({ fetcher: badFetcher, now: t0 });
    await refreshTradeCalendar({ fetcher: badFetcher, now: t0 + 60_000 }); // 间隔内不重试
    assert.equal(badCalls, 1);
    await refreshTradeCalendar({ fetcher: badFetcher, now: t0 + TRADE_CALENDAR_RETRY_MS + 1 }); // 间隔后重试
    assert.equal(badCalls, 2);
  } finally {
    resetTradeCalendarForTest();
  }
});

test("calendar：httpFetchTradeDates 客户端 —— 协议解析与降级（对齐侧车 /trade-dates）", async () => {
  const { httpFetchTradeDates: fetcher, normalizeTradeDates: normalize } = await import(
    "../src/server/akshare.ts"
  );
  // 依次返回：200 协议数据 / 503 降级 / 200 ok!=true / 200 非 JSON
  const script: { status: number; body: string }[] = [
    {
      status: 200,
      body: JSON.stringify({
        ok: true,
        data: { count: 2, trade_dates: ["2026-12-16", "bad", "2026-12-17"] },
      }),
    },
    { status: 503, body: JSON.stringify({ ok: false, degraded: true, reason: "upstream akshare failed" }) },
    { status: 200, body: JSON.stringify({ ok: false, degraded: true, reason: "upstream down" }) },
    { status: 200, body: "not-json" },
  ];
  const server = http.createServer((req, res) => {
    const next = script.shift() ?? { status: 500, body: "" };
    res.writeHead(next.status, { "Content-Type": "application/json" });
    res.end(next.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.AKSHARE_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const r1 = await fetcher();
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.ok ? r1.tradeDates : [], ["2026-12-16", "2026-12-17"], "非法日期行剔除");
    assert.deepEqual(normalize(["2026-12-17", "20261217", 42, null, "2026-12-17"]), ["2026-12-17"], "去重升序");

    const r2 = await fetcher();
    assert.equal(r2.ok, false, "HTTP 503 → 降级不抛");
    assert.ok(r2.degraded);

    const r3 = await fetcher();
    assert.equal(r3.ok, false, "200 但 ok!=true → 降级");
    assert.equal(r3.ok ? null : r3.reason, "upstream down", "透传侧车 reason");

    const r4 = await fetcher();
    assert.equal(r4.ok, false, "非 JSON 响应 → 降级不抛");
  } finally {
    delete process.env.AKSHARE_BASE_URL;
    server.close();
  }
});

// ---------- API ----------

test("API：POST /api/scan/run + GET /api/scan/results 端到端", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedSeries("SH600519", RISING);
    const { createApp } = await import("../src/server/index.ts");
    const app = createApp(); // 默认不启动定时器
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      // 手动触发（显式 date）
      const run = await fetch(`${base}/api/scan/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: T0 }),
      });
      assert.equal(run.status, 200);
      const runBody = (await run.json()) as { date: string; signals: number; universe: number };
      assert.equal(runBody.date, T0);
      assert.equal(runBody.universe, 1);
      assert.ok(runBody.signals >= 1);

      // 读结果（不过滤）
      const res1 = await fetch(`${base}/api/scan/results?date=${T0}`);
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as { date: string; count: number; results: { strategy: string }[] };
      assert.equal(body1.date, T0);
      assert.equal(body1.count, body1.results.length);
      assert.ok(body1.count >= 1);

      // 读结果（strategy 过滤）
      const res2 = await fetch(`${base}/api/scan/results?date=${T0}&strategy=breakout`);
      const body2 = (await res2.json()) as { strategy: string | null; results: { strategy: string }[] };
      assert.equal(body2.strategy, "breakout");
      assert.ok(body2.results.length >= 1);
      assert.ok(body2.results.every((r) => r.strategy === "breakout"));

      // 缺 date → 400
      const res3 = await fetch(`${base}/api/scan/results`);
      assert.equal(res3.status, 400);
      // 非法 date → 400
      const res4 = await fetch(`${base}/api/scan/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: "not-a-date" }),
      });
      assert.equal(res4.status, 400);
    } finally {
      server.close();
    }
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("API：POST /api/scan/run 默认今天（北京时间口径）", async () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    const { createApp } = await import("../src/server/index.ts");
    const { beijingToday } = await import("../src/server/signals.ts");
    const app = createApp();
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const run = await fetch(`${base}/api/scan/run`, { method: "POST", body: "{}" });
      assert.equal(run.status, 200);
      const body = (await run.json()) as { date: string };
      assert.equal(body.date, beijingToday(), "缺省 date 应为北京时间今天");
    } finally {
      server.close();
    }
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------------------------------------------------------------------------
// D1 回归修复（批2e）：date 校验追加真实日历日检查（拦 2026-13-99 / 2026-02-31）
// ---------------------------------------------------------------------------

test("D1：滚动日期（2026-02-31 / 2026-13-99 / 2026-00-10）被真实日历日检查拦截（scan/run + scan/results）", async () => {
  freshDb();
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    for (const bad of ["2026-02-31", "2026-13-99", "2026-00-10", "2026-04-31"]) {
      // POST /api/scan/run：Date.parse 会滚动这些日期，必须 400
      const runRes = await fetch(`${base}/api/scan/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date: bad }),
      });
      assert.equal(runRes.status, 400, `scan/run 应拒绝 ${bad}`);
      const runBody = (await runRes.json()) as { error?: string };
      assert.ok((runBody.error ?? "").includes("真实存在"), `scan/run 错误信息应说明真实日期：${bad}`);

      // GET /api/scan/results：同样 400
      const resRes = await fetch(`${base}/api/scan/results?date=${bad}`);
      assert.equal(resRes.status, 400, `scan/results 应拒绝 ${bad}`);
    }
    // 合法真实日期不受影响（格式合法但库中无数据，应 200 空结果而非 400）
    const okRes = await fetch(`${base}/api/scan/results?date=2024-02-29`);
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as { count: number };
    assert.equal(okBody.count, 0);
  } finally {
    server.close();
    closeDb();
  }
});
