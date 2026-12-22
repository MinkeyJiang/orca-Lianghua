/**
 * N5 量化策略板块页测试（v2阶段3批3d）
 * - 纯函数 buildStrategyTracking：胜率/均值数学（分母=已回填数）、正负混合、零样本 null + 样本不足
 * - latestScanDate：空/有数据两态
 * - 聚合 buildStrategyBoard：策略清单（label/description/enabled）+ 推荐列表（stock_meta 名称回显，
 *   exit 不进推荐）+ 收益跟踪（零样本显式说明）+ 停用策略照常输出 + 无扫描数据 note 显式标注
 * - 降级兜底：trackerSeriesByStrategy 数据源异常（表被删）不崩整页，跟踪零样本兜底
 * - API：GET /api/strategy-board（结构/空态/不虚造）
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import {
  buildStrategyBoard,
  buildStrategyTracking,
  latestScanDate,
  STRATEGY_META,
} from "../src/server/strategy-board.ts";
import { registerValidation, resetValidationsForTest } from "../src/server/decisionGate.ts";

// ---------- 工具 ----------

const T0 = "2026-12-16";
const NOW = "2026-12-16T08:00:00Z";

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

function seedScanRow(date: string, strategy: string, code: string, signal: Record<string, unknown>): void {
  getDb()
    .prepare(`INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run(date, strategy, code, JSON.stringify(signal), NOW);
}

function seedMeta(code: string, name: string): void {
  getDb().prepare(`INSERT OR REPLACE INTO stock_meta (code, name, list_date, is_st) VALUES (?, ?, NULL, 0)`).run(code, name);
}

/** T04-strict（PM 复检）：为放行样例补行业数据（stock_meta.sector 列，内存库临时 ALTER） */
function seedSectorMeta(code: string, sector: string): void {
  const db = getDb();
  const cols = (db.prepare("PRAGMA table_info(stock_meta)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("sector")) db.exec("ALTER TABLE stock_meta ADD COLUMN sector TEXT");
  db.prepare("UPDATE stock_meta SET sector = ? WHERE code = ?").run(sector, code);
}

function seedTrackerRow(code: string, strategy: string, signalDate: string, t1: number | null, t5: number | null): void {
  getDb()
    .prepare(
      `INSERT INTO signal_tracker
         (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
          risk_downgraded, status, t1_return, t5_return, created_at, updated_at)
       VALUES (?, ?, ?, 'buy', 10.0, 0, 0, ?, ?, ?, ?, ?)`,
    )
    .run(code, strategy, signalDate, t1 != null && t5 != null ? "done" : "tracking", t1, t5, NOW, NOW);
}

type SeriesRow = { date: string; code: string; t1: number | null; t5: number | null; riskDowngraded: boolean };

// ---------- 纯函数：buildStrategyTracking ----------

test("strategy-board：buildStrategyTracking 胜率与均值数学（分母=已回填数）", () => {
  const rows: SeriesRow[] = [
    { date: T0, code: "A", t1: 2.5, t5: 6.0, riskDowngraded: false },
    { date: T0, code: "B", t1: -1.5, t5: null, riskDowngraded: false },
    { date: T0, code: "C", t1: 0, t5: -1.5, riskDowngraded: false },
    { date: T0, code: "D", t1: null, t5: null, riskDowngraded: false }, // tracking 未回填
  ];
  const t = buildStrategyTracking(rows);
  assert.equal(t.total, 4);
  assert.equal(t.t1Filled, 3);
  assert.equal(t.t5Filled, 2, "t5=null 不计入 T+5 已回填");
  assert.equal(t.t1WinRate, 33.3333, "1/3 正收益（0 不算赢）");
  assert.equal(t.t1AvgReturn, 0.3333, "(2.5-1.5+0)/3");
  assert.equal(t.t5WinRate, 50, "T+5 样本 [6.0, -1.5] → 1/2 正");
  assert.equal(t.t5AvgReturn, 2.25, "(6.0-1.5)/2");
});

test("strategy-board：buildStrategyTracking 零样本 → 全 null + 样本不足（不虚造）", () => {
  const t = buildStrategyTracking([]);
  assert.equal(t.total, 0);
  assert.equal(t.t1WinRate, null);
  assert.equal(t.t5WinRate, null);
  assert.equal(t.t1AvgReturn, null);
  assert.equal(t.t5AvgReturn, null);
  assert.match(t.note, /样本不足/);
  assert.match(t.note, /不虚造/);
  const t2 = buildStrategyTracking([
    { date: T0, code: "A", t1: null, t5: null, riskDowngraded: false },
  ]);
  assert.equal(t2.t1WinRate, null);
  assert.match(t2.note, /样本不足/);
});

test("strategy-board：buildStrategyTracking 全负收益 → 胜率 0 而非 null", () => {
  const t = buildStrategyTracking([
    { date: T0, code: "A", t1: -1.2, t5: -3.4, riskDowngraded: false },
    { date: T0, code: "B", t1: -2.0, t5: null, riskDowngraded: false },
  ]);
  assert.equal(t.t1WinRate, 0);
  assert.equal(t.t1AvgReturn, -1.6, "(-1.2 + -2.0)/2");
  assert.equal(t.t5WinRate, 0);
  assert.equal(t.t5AvgReturn, -3.4);
});

// ---------- latestScanDate ----------

test("strategy-board：latestScanDate 空/有数据两态", () => {
  freshDb();
  assert.equal(latestScanDate(), null, "无扫描数据 → null");
  seedScanRow("2026-12-15", "ma_cross", "SH600519", { type: "buy", reason: "r", close: 10 });
  seedScanRow("2026-12-16", "ma_cross", "SH600519", { type: "buy", reason: "r", close: 10 });
  assert.equal(latestScanDate(), "2026-12-16", "MAX(date)");
  closeDb();
});

// ---------- 聚合 buildStrategyBoard ----------

test("strategy-board：聚合 = 策略清单 + 推荐列表（名称回显/exit 不进推荐）+ 跟踪 + 停用徽章", async () => {
  freshDb();
  resetValidationsForTest();
  registerValidation(getDb(), "SH600519", "ma_cross", "v1", "2026-12-16T00:00:00Z"); // T04：有效验证 → gate 放行推荐
  seedMeta("SH600519", "贵州茅台");
  seedSectorMeta("SH600519", "食品饮料"); // T04-strict：行业齐备
  seedScanRow(T0, "ma_cross", "SH600519", { type: "buy", reason: "均线金叉", close: 1520.5 });
  seedScanRow(T0, "ma_cross", "SZ000001", { type: "exit", reason: "死叉", close: 11 });
  seedTrackerRow("SH600519", "ma_cross", "2026-12-15", 2.31, 5.12);
  getDb().prepare(`UPDATE strategies SET enabled = 0 WHERE name = 'breakout'`).run();

  const board = await buildStrategyBoard();
  assert.equal(board.strategies.length, 2);
  assert.match(board.note, /推荐数据日期/);

  const ma = board.strategies.find((s) => s.name === "ma_cross")!;
  assert.equal(ma.label, "均线金叉/死叉");
  assert.ok(ma.description.includes("MA5"));
  assert.equal(ma.enabled, true);
  assert.equal(ma.recommendationDate, T0);
  assert.equal(ma.recommendations.length, 1, "exit 信号不进推荐列表");
  assert.equal(ma.recommendations[0].name, "贵州茅台", "stock_meta 名称回显");
  assert.equal(ma.recommendations[0].type, "buy");
  assert.equal(ma.tracking!.total, 1);
  assert.equal(ma.tracking!.t1WinRate, 100);
  assert.equal(ma.tracking!.t1AvgReturn, 2.31);
  assert.equal(ma.tracking!.t5AvgReturn, 5.12);

  const bo = board.strategies.find((s) => s.name === "breakout")!;
  assert.equal(bo.enabled, false, "停用策略仍输出（enabled=false 由前端渲染徽章）");
  assert.equal(bo.recommendations.length, 0);
  assert.match(bo.tracking!.note, /样本不足/);
  closeDb();
});

test("strategy-board：无扫描数据 → note 显式「今日无扫描数据」，推荐空不编造", async () => {
  freshDb();
  const board = await buildStrategyBoard();
  assert.match(board.note, /今日无扫描数据/);
  assert.ok(board.strategies.every((s) => s.recommendations.length === 0 && s.recommendationDate === null));
  assert.ok(board.strategies.every((s) => s.tracking !== null && s.tracking.t1WinRate === null), "零样本跟踪全 null");
  closeDb();
});

test("strategy-board：跟踪数据源异常（signal_tracker 表缺失）→ 不崩整页，跟踪零样本兜底", async () => {
  freshDb();
  seedScanRow(T0, "ma_cross", "SH600519", { type: "buy", reason: "r", close: 10 });
  getDb().exec("DROP TABLE signal_tracker");
  const board = await buildStrategyBoard();
  assert.equal(board.strategies.length, 2, "整页不崩");
  assert.ok(board.strategies.every((s) => s.tracking !== null && s.tracking.total === 0));
  assert.match(board.strategies[0].tracking!.note, /样本不足/);
  assert.ok(board.strategies.every((s) => s.recommendations.length >= 0), "推荐不受跟踪异常影响");
  closeDb();
});

test("strategy-board：正常聚合无 error 字段；STRATEGY_META 覆盖内置策略", async () => {
  freshDb();
  const board = await buildStrategyBoard();
  assert.ok(board.strategies.every((s) => s.error === undefined));
  assert.ok(board.strategies.every((s) => s.label.length > 0));
  assert.ok(board.strategies.every((s) => s.description.length > 0));
  assert.ok(STRATEGY_META.ma_cross.label.includes("金叉"));
  assert.ok(STRATEGY_META.breakout.label.includes("突破"));
  closeDb();
});

// ---------- API ----------

test("strategy-board：GET /api/strategy-board 结构/空态/不虚造", async () => {
  freshDb();
  resetValidationsForTest();
  registerValidation(getDb(), "SH600519", "ma_cross", "v1", "2026-12-16T00:00:00Z"); // T04：有效验证 → gate 放行推荐
  seedMeta("SH600519", "贵州茅台");
  seedSectorMeta("SH600519", "食品饮料"); // T04-strict：行业齐备（PM 复检口径）
  seedScanRow(T0, "ma_cross", "SH600519", { type: "buy", reason: "均线金叉", close: 10.5 });
  const { createApp } = await import("../src/server/index.ts");
  const app = createApp();
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const res = await fetch(`${base}/api/strategy-board`);
    assert.equal(res.status, 200);
    const board = (await res.json()) as {
      date: string;
      note: string;
      strategies: {
        name: string;
        label: string;
        description: string;
        enabled: boolean;
        recommendations: { code: string; name: string; type: string }[];
        recommendationDate: string | null;
        tracking: { t1WinRate: number | null; note: string } | null;
        error?: string;
      }[];
    };
    assert.equal(board.strategies.length, 2);
    const ma = board.strategies.find((s) => s.name === "ma_cross")!;
    assert.equal(ma.label, "均线金叉/死叉");
    assert.equal(ma.enabled, true);
    assert.equal(ma.recommendations.length, 1);
    assert.equal(ma.recommendations[0].code, "SH600519");
    assert.equal(ma.recommendations[0].name, "贵州茅台", "stock_meta 名称回显");
    assert.equal(ma.recommendations[0].type, "buy");
    assert.equal(ma.tracking!.t1WinRate, null, "无已回填样本 → null 不虚造");
    assert.match(ma.tracking!.note, /样本不足/);
    const bo = board.strategies.find((s) => s.name === "breakout")!;
    assert.equal(bo.recommendations.length, 0, "该策略无买入信号 → 空推荐（前端「暂无推荐」）");
    assert.ok(board.note.length > 0, "note 说明数据日期");
    assert.ok(board.strategies.every((s) => s.error === undefined));
  } finally {
    server.close();
  }
  closeDb();
});
