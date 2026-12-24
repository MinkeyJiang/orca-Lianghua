/**
 * M9 信号跟踪测试（v2阶段3批3b）
 * - 迁移 v6：signal_tracker 表结构 / TARGET_SCHEMA_VERSION=6 / UNIQUE 约束
 * - 登记：registerSignalsFromScan（只登 buy / 幂等 / risk_downgraded / trigger_price_missing）
 * - 表现回填：closeAfterTradingDays（停牌顺延 / 不足→null）/ backfillTrackerReturns
 *   （T+1/T+5 收益数学 / done 判定 / trigger_price 缺失不回填不虚造 / maybeBackfill 同日去重）
 * - 查询：listTrackerRows（日期过滤 / limit 裁剪）/ trackerSummary（胜率分母=已回填数）
 * - 批3d 铺路：trackerSeriesByStrategy 分组时间序列
 * - API：GET /api/signals/track、/api/signals/track/summary（含非法 date 400）
 * - 扫描链路集成：runScan 后自动登记 / 幂等重扫不重复登记
 * - 回归小修 N1：advice 非持仓强买条目透传当日扫描 riskFlags
 * - 回归小修 N2：spot ok:true 空快照不当有效数据缓存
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
  registerSignalsFromScan,
  closeAfterTradingDays,
  loadKlineCloses,
  backfillTrackerReturns,
  maybeBackfillTracker,
  resetTrackerBackfillForTest,
  trackerSeriesByStrategy,
  listTrackerRows,
  trackerSummary,
} from "../src/server/signal-tracker.ts";
import { runScan } from "../src/server/scan.ts";
import { getSpotSnapshot, _resetSpotCache } from "../src/server/spot.ts";
import { buildAdvice } from "../src/server/advice.ts";

// ---------- 工具 ----------

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

const T0 = "2026-12-16"; // 信号日基准
const NOW = "2026-12-16T08:00:00Z";

/** 插入 kline_day（date 显式给定，停牌场景由调用方控制） */
function seedKline(code: string, date: string, close: number): void {
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(code, date, close, close, close * 0.995, close, 10000, "test", NOW);
}

/** 插入 scan_results（signal_json 完整形态：type/reason/close/riskDowngraded/riskFlags） */
function seedScanRow(date: string, strategy: string, code: string, signal: Record<string, unknown>): void {
  getDb()
    .prepare(`INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(date, strategy, code, JSON.stringify(signal), NOW);
}

/** 直插跟踪行（回填单测用，精确控制初始状态） */
function seedTrackerRow(
  code: string,
  signalDate: string,
  opts: { triggerPrice?: number | null; missing?: boolean; riskDowngraded?: boolean } = {},
): number {
  const res = getDb()
    .prepare(
      `INSERT INTO signal_tracker
         (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
          risk_downgraded, status, created_at, updated_at)
       VALUES (?, 'ma_cross', ?, 'buy', ?, ?, ?, 'tracking', ?, ?)`,
    )
    .run(
      code,
      signalDate,
      opts.missing || opts.triggerPrice == null ? null : opts.triggerPrice,
      opts.missing || opts.triggerPrice == null ? 1 : 0,
      opts.riskDowngraded ? 1 : 0,
      NOW,
      NOW,
    );
  return Number(res.lastInsertRowid);
}

/** 合成连续日K（自然日连续；close 序列末日在 endDate） */
function seedSeries(code: string, closes: number[], endDate: string = T0): void {
  const end = Date.parse(`${endDate}T00:00:00Z`);
  const start = end - (closes.length - 1) * 86400000;
  const tx = getDb().transaction(() => {
    closes.forEach((c, i) => {
      seedKline(code, new Date(start + i * 86400000).toISOString().slice(0, 10), c);
    });
  });
  tx();
}

/** 写临时 stock_meta fixture，返回文件路径（AKSHARE_META_FILE 注入约定） */
function writeMetaFixture(metas: { code: string; name: string | null; list_date: string | null; is_st: number }[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sig-tracker-"));
  const file = path.join(dir, "meta.json");
  fs.writeFileSync(file, JSON.stringify(metas), "utf8");
  return file;
}

// ---------- 迁移 v6 ----------

test("signal-tracker：迁移 v6 建 signal_tracker 表与索引（T10 起 v14 只增追加批次/缺因列）", () => {
  freshDb();
  const db = getDb();
  assert.equal(Number(db.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
  const cols = (db.prepare("PRAGMA table_info(signal_tracker)").all() as { name: string }[]).map((c) => c.name);
  // v6 原始 15 列（前缀）+ T10 v14 追加列（只增不改，E12 分母口径存储层）
  assert.deepEqual(cols, [
    "id", "code", "strategy", "signal_date", "signal_type",
    "trigger_price", "trigger_price_missing", "risk_downgraded", "status",
    "t1_return", "t1_date", "t5_return", "t5_date", "created_at", "updated_at",
    "batch_job_id", "revision_id", "snapshot_id", "t1_missing_reason", "t5_missing_reason",
  ]);
  const idx = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_signal_tracker_date','idx_signal_tracker_status') ORDER BY name",
    )
    .all() as { name: string }[];
  assert.deepEqual(idx.map((t) => t.name), ["idx_signal_tracker_date", "idx_signal_tracker_status"]);
  closeDb();
});

test("signal-tracker：重复迁移幂等", () => {
  freshDb();
  const db = getDb();
  runMigrations(db); // 重复执行不报错
  assert.equal(Number(db.pragma("user_version", { simple: true })), TARGET_SCHEMA_VERSION);
  closeDb();
});

test("signal-tracker：UNIQUE(code,signal_date,strategy) 拒绝重复登记", () => {
  freshDb();
  const db = getDb();
  seedTrackerRow("SH600519", T0, { triggerPrice: 10 });
  assert.throws(() => {
    db.prepare(
      `INSERT INTO signal_tracker (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing, risk_downgraded, status, created_at, updated_at)
       VALUES ('SH600519','ma_cross','2026-12-16','buy',10,0,0,'tracking','2026-12-16T08:00:00Z','2026-12-16T08:00:00Z')`,
    ).run();
  });
  closeDb();
});

// ---------- 登记 ----------

test("signal-tracker：registerSignalsFromScan 只登 buy、幂等、risk_downgraded 与信号价缺失标注", () => {
  freshDb();
  const rows = [
    { date: T0, strategy: "ma_cross", code: "SH600519", signal_json: JSON.stringify({ type: "buy", reason: "金叉", close: 1500 }) },
    { date: T0, strategy: "breakout", code: "SH600519", signal_json: JSON.stringify({ type: "buy", reason: "突破", close: 1500, riskDowngraded: true }) },
    { date: T0, strategy: "ma_cross", code: "SZ000001", signal_json: JSON.stringify({ type: "exit", reason: "死叉", close: 9 }) },
    { date: T0, strategy: "ma_cross", code: "SZ300750", signal_json: JSON.stringify({ type: "buy", reason: "无收盘价", close: null }) },
    { date: T0, strategy: "ma_cross", code: "SZ000651", signal_json: "{bad json" },
  ];
  const added = registerSignalsFromScan(T0, rows);
  assert.equal(added, 3, "两条正常 buy + 一条无收盘价 buy；exit 与坏 JSON 跳过");
  const rowsDb = getDb().prepare("SELECT * FROM signal_tracker ORDER BY id").all() as Record<string, unknown>[];
  assert.equal(rowsDb.length, 3);
  assert.equal(rowsDb[0].trigger_price, 1500);
  assert.equal(rowsDb[0].trigger_price_missing, 0);
  assert.equal(rowsDb[0].status, "tracking");
  assert.equal(rowsDb[1].risk_downgraded, 1, "风控降级信号登记时标注 risk_downgraded=1");
  assert.equal(rowsDb[2].trigger_price, null);
  assert.equal(rowsDb[2].trigger_price_missing, 1, "close 缺失 → 显式 trigger_price_missing=1");
  // 幂等：同 code+date+strategy 重扫不重复
  const again = registerSignalsFromScan(T0, rows);
  assert.equal(again, 0, "重扫新增 0 条");
  assert.equal((getDb().prepare("SELECT COUNT(*) AS n FROM signal_tracker").get() as { n: number }).n, 3);
  closeDb();
});

// ---------- 表现回填 ----------

test("signal-tracker：closeAfterTradingDays 交易日序（停牌顺延 / 不足→null / 严格晚于信号日）", () => {
  const klines = [
    { date: "2026-12-15", close: 10 },
    { date: "2026-12-16", close: 10.5 },
    { date: "2026-12-17", close: 11 },
    // 12-19/12-20 周末 + 12-18 停牌：无K线
    { date: "2026-12-21", close: 12 },
    { date: "2026-12-22", close: 13 },
    { date: "2026-12-23", close: 14 },
    { date: "2026-12-24", close: 15 },
  ];
  const t1 = closeAfterTradingDays(klines, "2026-12-16", 1);
  assert.ok(t1);
  assert.equal(t1.date, "2026-12-17", "第1个实际交易日");
  const t5 = closeAfterTradingDays(klines, "2026-12-16", 5);
  assert.ok(t5);
  assert.equal(t5.date, "2026-12-24", "第5个实际交易日（缺日顺延）");
  assert.equal(closeAfterTradingDays(klines, "2026-12-16", 6), null, "只有5根后续K线，第6日 → null 不虚造");
  assert.equal(closeAfterTradingDays(klines, "2026-12-24", 1), null, "信号日之后无K线 → null");
  const strict = closeAfterTradingDays(klines, "2026-12-15", 1);
  assert.ok(strict);
  assert.equal(strict.date, "2026-12-16", "信号日当日不计（严格晚于）");
});

test("signal-tracker：loadKlineCloses 返回日期升序", () => {
  freshDb();
  seedKline("SH600519", "2026-12-17", 11);
  seedKline("SH600519", "2026-12-16", 10.5);
  const rows = loadKlineCloses("SH600519");
  assert.deepEqual(rows.map((r) => r.date), ["2026-12-16", "2026-12-17"]);
  closeDb();
});

test("signal-tracker：backfillTrackerReturns T+1/T+5 收益与 done 判定（T10 市场日口径）", () => {
  freshDb();
  // 信号日 12-16（周三）trigger=10；后续市场日 12-17/18/21/22/23 五根K线 →
  // T+1（12-17）=+10%、T+5（12-23）=+50% → done（T10：按市场日定位，周末不计数）
  seedTrackerRow("SH600519", T0, { triggerPrice: 10 });
  [["2026-12-17", 11], ["2026-12-18", 12], ["2026-12-21", 13], ["2026-12-22", 14], ["2026-12-23", 15]].forEach(([d, c]) =>
    seedKline("SH600519", d as string, c as number),
  );
  const r1 = backfillTrackerReturns();
  assert.equal(r1.examined, 1);
  assert.equal(r1.backfilled, 1);
  const row = getDb().prepare("SELECT * FROM signal_tracker WHERE id = 1").get() as Record<string, unknown>;
  assert.equal(row.t1_return, 10);
  assert.equal(row.t1_date, "2026-12-17");
  assert.equal(row.t5_return, 50);
  assert.equal(row.t5_date, "2026-12-23", "第5个市场交易日 = 12-23（12-19/20 周末不计）");
  assert.equal(row.status, "done");
  // 幂等：已 done 不再回查
  const r2 = backfillTrackerReturns();
  assert.equal(r2.examined, 0);
  closeDb();
});

test("signal-tracker：仅1根后续K线 → T+1 回填、保持 tracking（数据不足不虚造，二次回填不空转）", () => {
  freshDb();
  seedTrackerRow("SH600519", T0, { triggerPrice: 10 });
  seedKline("SH600519", "2026-12-17", 11);
  const r = backfillTrackerReturns();
  assert.equal(r.backfilled, 1);
  const row = getDb().prepare("SELECT * FROM signal_tracker WHERE id = 1").get() as Record<string, unknown>;
  assert.equal(row.t1_return, 10);
  assert.equal(row.t5_return, null);
  assert.equal(row.status, "tracking", "T+5 未回填，保持 tracking");
  // 第二个市场日K线到齐后仍未到5根：继续 tracking，不空转
  seedKline("SH600519", "2026-12-18", 12);
  const r2 = backfillTrackerReturns();
  assert.equal(r2.backfilled, 0, "无新数据不空转");
  const row2 = getDb().prepare("SELECT * FROM signal_tracker WHERE id = 1").get() as Record<string, unknown>;
  assert.equal(row2.status, "tracking");
  closeDb();
});

test("signal-tracker：K线全部到齐（5个市场日）→ T+5 回填并 done", () => {
  freshDb();
  seedTrackerRow("SH600519", T0, { triggerPrice: 10 });
  [["2026-12-17", 11], ["2026-12-18", 12], ["2026-12-21", 13]].forEach(([d, c]) => seedKline("SH600519", d as string, c as number));
  backfillTrackerReturns();
  let row = getDb().prepare("SELECT * FROM signal_tracker WHERE id = 1").get() as Record<string, unknown>;
  assert.equal(row.status, "tracking", "仅3个市场日有K线，数据不足保持 tracking");
  // 补齐第4、5个市场日（12-22、12-23）
  [["2026-12-22", 14], ["2026-12-23", 15]].forEach(([d, c]) => seedKline("SH600519", d as string, c as number));
  const r2 = backfillTrackerReturns();
  assert.equal(r2.backfilled, 1);
  row = getDb().prepare("SELECT * FROM signal_tracker WHERE id = 1").get() as Record<string, unknown>;
  assert.equal(row.status, "done", "T+5 回填后 done");
  assert.equal(row.t5_return, 50);
  assert.equal(row.t5_date, "2026-12-23", "第5个市场交易日 = 12-23（收盘15）");
  closeDb();
});

test("signal-tracker：trigger_price 缺失 → 不回填不虚造（保持 tracking）+ F3 缺因落库回归", () => {
  freshDb();
  seedTrackerRow("SH600519", T0, { missing: true });
  [11, 12, 13, 14, 15].forEach((c, i) => seedKline("SH600519", `2026-12-${17 + i}`, c));
  const r = backfillTrackerReturns();
  assert.equal(r.examined, 1);
  assert.equal(r.backfilled, 0, "trigger_price_missing 行不回填");
  const row = getDb().prepare("SELECT * FROM signal_tracker WHERE id = 1").get() as Record<string, unknown>;
  assert.equal(row.status, "tracking");
  assert.equal(row.t1_return, null);
  // F3（PM 终审）：缺价分支必须触达 13 占位的 UPDATE 并把缺因落库；
  // 修复前 11 实参对 13 占位 → better-sqlite3 RangeError，被 catch 吞掉 → 死代码。
  assert.equal(
    row.t1_missing_reason,
    "信号价缺失（trigger_price_missing=1）不回填不虚造",
    "缺因落库 t1_missing_reason（不再是不写入的死代码）",
  );
  assert.equal(row.t5_missing_reason, null, "t5_missing_reason 保持 null（该分支只指认 T+1 缺因，不虚造 T+5）");
  assert.ok(String(row.updated_at) > NOW, "缺价分支触达 UPDATE（updated_at 前进；修复前异常被吞 updated_at 不变）");
  closeDb();
});

test("signal-tracker：maybeBackfillTracker 同日去重 + 次日可再回填", () => {
  freshDb();
  seedTrackerRow("SH600519", T0, { triggerPrice: 10 });
  // 无后续K线 → 0 回填但正常返回统计
  const a = maybeBackfillTracker("2026-12-16");
  assert.ok(a);
  assert.equal(a.backfilled, 0);
  assert.equal(maybeBackfillTracker("2026-12-16"), null, "同日第二次 → null（去重）");
  const b = maybeBackfillTracker("2026-12-17");
  assert.ok(b, "次日允许再回填");
  resetTrackerBackfillForTest();
  closeDb();
});

// ---------- 查询与汇总 ----------

test("signal-tracker：trackerSeriesByStrategy 按策略分组 + riskDowngraded 标注", () => {
  freshDb();
  seedTrackerRow("SH600519", T0, { triggerPrice: 10 });
  getDb().prepare("UPDATE signal_tracker SET t1_return = 5, t5_return = 12, status = 'done' WHERE id = 1").run();
  getDb()
    .prepare(
      `INSERT INTO signal_tracker (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing, risk_downgraded, status, t1_return, t5_return, created_at, updated_at)
       VALUES ('SH600519', 'breakout', '2026-12-16', 'buy', 10, 0, 1, 'done', -3, null, ?, ?)`,
    )
    .run(NOW, NOW);
  const series = trackerSeriesByStrategy();
  assert.equal(series.get("ma_cross")?.length, 1);
  assert.equal(series.get("ma_cross")?.[0]?.t1, 5);
  assert.equal(series.get("ma_cross")?.[0]?.t5, 12);
  assert.equal(series.get("breakout")?.length, 1);
  assert.equal(series.get("breakout")?.[0]?.riskDowngraded, true);
  assert.equal(series.get("breakout")?.[0]?.t1, -3);
  assert.equal(series.get("breakout")?.[0]?.t5, null);
  closeDb();
});

test("signal-tracker：listTrackerRows 日期过滤与 limit 裁剪", () => {
  freshDb();
  for (let i = 0; i < 3; i++) seedTrackerRow(`CODE${i}`, T0);
  seedTrackerRow("SH600519", "2026-12-15");
  assert.equal(listTrackerRows().length, 4);
  assert.equal(listTrackerRows(T0).length, 3);
  assert.equal(listTrackerRows(undefined, 2).length, 2);
  assert.equal(listTrackerRows(undefined, 0).length, 4, "limit=0 → 回退默认 100（全量返回）");
  assert.equal(listTrackerRows(undefined, NaN).length, 4, "NaN → 回退默认 100");
  assert.equal(listTrackerRows(undefined, 99999).length, 4, "超大 limit → 500 上限内全量");
  closeDb();
});

test("signal-tracker：trackerSummary 胜率分母=已回填数，空库显式说明", () => {
  freshDb();
  const empty = trackerSummary();
  assert.equal(empty.total, 0);
  assert.equal(empty.t1WinRate, null, "无样本 → 胜率 null 不虚造");
  assert.ok(empty.note.includes("样本不足"));
  getDb()
    .prepare(
      `INSERT INTO signal_tracker (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing, risk_downgraded, status, t1_return, t5_return, created_at, updated_at)
       VALUES ('A','ma_cross','2026-12-16','buy',10,0,0,'done',10,15,?,?)`,
    )
    .run(NOW, NOW);
  getDb()
    .prepare(
      `INSERT INTO signal_tracker (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing, risk_downgraded, status, t1_return, t5_return, created_at, updated_at)
       VALUES ('B','ma_cross','2026-12-16','buy',10,0,0,'done',null,-2,?,?)`,
    )
    .run(NOW, NOW);
  const s = trackerSummary();
  assert.equal(s.total, 2);
  assert.equal(s.t1Filled, 1, "A 行 t1 已回填，B 行 t1 为 null");
  assert.equal(s.t5Filled, 2, "两行 t5 均已回填");
  assert.equal(s.t1WinRate, 100, "T+1 已回填1条且 >0 → 100%");
  assert.equal(s.t5WinRate, 50, "T+5 已回填2条，1 条 >0 → 50%");
  assert.ok(s.note.includes("样本量"));
  assert.equal(trackerSummary(T0).total, 2);
  const other = trackerSummary("2026-12-01");
  assert.equal(other.total, 0);
  assert.equal(other.t1WinRate, null);
  closeDb();
});

// ---------- API ----------

test("signal-tracker API：track 列表/日期过滤/limit、summary、非法 date 400", async () => {
  freshDb();
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${(addr as { port: number }).port}`;
  try {
    seedTrackerRow("SH600519", T0);
    seedTrackerRow("SZ000001", "2026-12-15");
    const res = await fetch(`${base}/api/signals/track`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { count: number; results: { code: string; signalDate: string }[] };
    assert.equal(body.count, 2);
    assert.deepEqual(
      body.results.map((r) => r.code).sort(),
      ["SH600519", "SZ000001"],
    );
    const res2 = await fetch(`${base}/api/signals/track?date=${T0}`);
    const body2 = (await res2.json()) as { count: number };
    assert.equal(body2.count, 1);
    const res2b = await fetch(`${base}/api/signals/track?limit=1`);
    const body2b = (await res2b.json()) as { count: number };
    assert.equal(body2b.count, 1);
    const res3 = await fetch(`${base}/api/signals/track?date=2026-02-31`);
    assert.equal(res3.status, 400, "滚动日期 2026-02-31 → 400");
    const res4 = await fetch(`${base}/api/signals/track?date=not-a-date`);
    assert.equal(res4.status, 400);
    const resS = await fetch(`${base}/api/signals/track/summary`);
    assert.equal(resS.status, 200);
    const sum = (await resS.json()) as { total: number; t1WinRate: number | null; note: string };
    assert.equal(sum.total, 2);
    assert.equal(sum.t1WinRate, null, "无回填样本 → 胜率 null 不虚造");
    assert.ok(sum.note.length > 0);
    const resBad = await fetch(`${base}/api/signals/track/summary?date=2026-13-01`);
    assert.equal(resBad.status, 400);
  } finally {
    server.close();
  }
});

// ---------- 扫描链路集成 ----------

test("signal-tracker：runScan 后自动登记 buy 信号（含幂等重扫）", () => {
  freshDb();
  const file = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
    { code: "SZ000001", name: "平安银行", list_date: "1991-04-03", is_st: 0 },
  ]);
  const prevMeta = process.env.AKSHARE_META_FILE;
  process.env.AKSHARE_META_FILE = file;
  try {
    // 上升序列（20根平坦10 + 1根上行10.5）→ 末日金叉+突破 → buy；
    // 无后续K线：回填空转（examined=0），不影响扫描。
    seedSeries("SH600519", [...Array(20).fill(10), 10.5]);
    const summary = runScan({ date: T0 });
    assert.ok(summary.signals >= 2, "SH600519 两个策略 buy 信号");
    const tracked = getDb().prepare("SELECT * FROM signal_tracker").all() as Record<string, unknown>[];
    assert.ok(tracked.length >= 2);
    assert.ok(tracked.every((r) => r.signal_type === "buy"));
    assert.ok(tracked.every((r) => r.code === "SH600519"), "FALLING 股只有 exit 信号，不登记");
    // 幂等重扫
    runScan({ date: T0 });
    assert.equal((getDb().prepare("SELECT COUNT(*) AS n FROM signal_tracker").get() as { n: number }).n, tracked.length, "重扫不重复登记");
  } finally {
    if (prevMeta === undefined) delete process.env.AKSHARE_META_FILE;
    else process.env.AKSHARE_META_FILE = prevMeta;
  }
  closeDb();
});

// ---------- 回归小修 N1 ----------

test("N1：advice 非持仓强买条目透传当日扫描 riskFlags/riskDowngraded", async () => {
  freshDb();
  { const { registerValidation, resetValidationsForTest } = await import("../src/server/decisionGate.ts");
    resetValidationsForTest();
    registerValidation(getDb(), "SH600519", "ma_cross", "v1", "2026-12-16T00:00:00Z");
    registerValidation(getDb(), "SZ000001", "ma_cross", "v1", "2026-12-16T00:00:00Z"); } // T04：有效验证 → gate 放行强买条目
  { // T04-strict（PM 复检）：行业齐备（stock_meta.sector 临时列），否则 gate 拒强买条目
    const db = getDb();
    const cols = (db.prepare("PRAGMA table_info(stock_meta)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("sector")) db.exec("ALTER TABLE stock_meta ADD COLUMN sector TEXT");
    db.prepare(`INSERT INTO stock_meta (code, name, list_date, is_st, sector) VALUES ('SH600519', '贵州茅台', NULL, 0, '食品饮料') ON CONFLICT(code) DO UPDATE SET name = excluded.name, sector = excluded.sector`).run();
    db.prepare(`INSERT INTO stock_meta (code, name, list_date, is_st, sector) VALUES ('SZ000001', '平安银行', NULL, 0, '银行') ON CONFLICT(code) DO UPDATE SET name = excluded.name, sector = excluded.sector`).run();
  }
  seedScanRow(T0, "ma_cross", "SH600519", {
    type: "buy",
    reason: "金叉",
    close: 10,
    riskDowngraded: true,
    riskFlags: [{ rule: "single_position", status: "triggered", message: "仓位超限" }],
  });
  const res = await buildAdvice(T0);
  const strong = res.items.find((it) => it.advice === "强买" && it.code === "SH600519");
  assert.ok(strong, "非持仓+买入信号 → 强买条目");
  assert.ok(Array.isArray(strong.riskFlags) && strong.riskFlags!.length === 1, "强买条目带 riskFlags");
  assert.equal(strong.riskFlags![0].rule, "single_position");
  assert.equal(strong.riskFlags![0].status, "triggered");
  // 无风控标注数据的信号 → 不虚造 riskFlags
  seedScanRow(T0, "ma_cross", "SZ000001", { type: "buy", reason: "突破", close: 9 });
  const res2 = await buildAdvice(T0);
  const strong2 = res2.items.find((it) => it.code === "SZ000001");
  assert.ok(strong2, "第二个强买条目存在");
  assert.equal(strong2.riskFlags, undefined, "无评估数据不虚造 riskFlags");
  closeDb();
});

// ---------- 回归小修 N2 ----------

test("N2：spot ok:true 空快照不当有效数据缓存（第二次请求重新取数）", async () => {
  freshDb();
  _resetSpotCache();
  let calls = 0;
  const stub = http.createServer((req, res) => {
    if (req.url?.startsWith("/spot")) {
      calls += 1;
      res.setHeader("Content-Type", "application/json");
      if (calls === 1) {
        res.end(JSON.stringify({ ok: true, data: { count: 0, stocks: [] } }));
      } else {
        res.end(
          JSON.stringify({
            ok: true,
            data: {
              count: 1,
              stocks: [{ code: "SH600519", name: "贵州茅台", price: 1500, pct_chg: 1.5, volume: 100, amount: 1e6 }],
            },
          }),
        );
      }
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const stubPort = (stub.address() as { port: number }).port;
  const prevUrl = process.env.AKSHARE_BASE_URL;
  process.env.AKSHARE_BASE_URL = `http://127.0.0.1:${stubPort}`;
  try {
    const s1 = await getSpotSnapshot();
    assert.equal("ok" in s1 && s1.ok, false, "空快照 → 降级 ok:false");
    assert.equal("reason" in s1 ? s1.reason : "", "侧车返回空快照（疑似数据异常），未缓存");
    const s2 = await getSpotSnapshot();
    assert.equal("stocks" in s2, true, "第二次请求重新取数成功");
    assert.equal((s2 as { stocks: unknown[] }).stocks.length, 1);
  } finally {
    stub.close();
    if (prevUrl === undefined) delete process.env.AKSHARE_BASE_URL;
    else process.env.AKSHARE_BASE_URL = prevUrl;
    _resetSpotCache();
  }
});
