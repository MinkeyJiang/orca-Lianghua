/**
 * T01 历史时点截断（R01 / C01）失败测试先行
 * =====================================
 * 问题（E02）：现实现先取每代码最新 N 根再找等于扫描日的行，找不到时用最后一行
 *   → D 缺行而 D+1 存在时拿后一天（D+1）判定并挂到 D；末行早于 D 时用旧信号；
 *   长参数预热不足。
 *
 * 目标行为（T01 定稿）：
 * - 查询层先限定 date ≤ D 再取窗口（先截日再分窗），窗口内精确匹配 D；
 * - D 缺失 → 判定 MISSING_D，该标的不产生候选，不回退用最后一行/旧信号；
 * - 预热检查：按策略参数所需窗口（如慢线 120）+ 判定日计算需求根数；不足 → 不判定，
 *   计入 warmup_insufficient（degraded 语义，不虚造信号）。
 *
 * 用例（对齐 12 C01）：
 *   C01-1  D−1 与 D+1 有柱、D 缺 → 缺 D 不判定，不产生候选（当前实现拿 D+1 判定 → 先红）；
 *   C01-2  时点稳定性：追加未来行不改变 D 输出；
 *   C01-3  121 根预热夹具下慢线 120 有足量时与全历史判定一致；
 *   C01-4  预热不足 → 不判定，warmup_insufficient 计数（不虚造信号）；
 *   C01-5  缺交易日历 → runScan 拒绝执行（CALENDAR_UNKNOWN 语义），不回退周一至五。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import {
  runScan,
  getScanResults,
  scanWindowCutoff,
  slowWindowOf,
  type RunScanSummary,
} from "../src/server/scan.ts";
import type { StockMeta } from "../src/server/scan.ts";

// ---------- 工具 ----------

/** 写临时 stock_meta fixture（AKSHARE_META_FILE 注入约定） */
function writeMetaFixture(metas: StockMeta[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-t01-"));
  const file = path.join(dir, "meta.json");
  fs.writeFileSync(file, JSON.stringify(metas), "utf8");
  return file;
}

/** 注入显式日期序列（每日一根：date → close），不开日历假设 */
function seedExplicit(code: string, rows: { date: string; close: number }[]): void {
  const ins = getDb().prepare(
    `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(code, date) DO UPDATE SET
       open = excluded.open, high = excluded.high, low = excluded.low,
       close = excluded.close, volume = excluded.volume`,
  );
  const tx = getDb().transaction(() => {
    for (const r of rows) {
      ins.run(code, r.date, r.close, r.close, r.close * 0.995, r.close, 10000, "test", "2026-01-01T00:00:00Z");
    }
  });
  tx();
}

function freshDb(): void {
  closeDb();
  openDb({ file: ":memory:" });
}

/** 由「末日前 20 根平坦 + 末根上行」构造 ma_cross 金叉序列（结束日 = endDate） */
function crossSeries(endDate: string, n = 21): { date: string; close: number }[] {
  const end = Date.parse(`${endDate}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => ({
    date: new Date(end - (n - 1 - i) * 86400000).toISOString().slice(0, 10),
    close: i < n - 1 ? 10 : 10.5,
  }));
}

const D = "2026-12-16"; // 扫描日 D（周三）

// ---------- C01-1：D−1 与 D+1 有柱、D 缺 → MISSING_D 零候选 ----------

test("T01 C01-1：D−1 与 D+1 有柱、D 缺 → 零新候选、不回退用 D+1 判定（当前实现先红）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    // D−1 及之前为金叉序列（D−1 恰为金叉日），D 缺柱，D+1 有柱（会再次触发/或用 D+1 数据判定）
    const rows = crossSeries("2026-12-15"); // 末日 = D−1
    // 追加 D+1 柱（D 缺）——若实现错拿 D+1 判定，会产生信号并挂到 D
    rows.push({ date: "2026-12-17", close: 10.6 });
    seedExplicit("SH600519", rows);

    const summary = runScan({ date: D, log: false });
    const results = getScanResults(D).filter((r) => r.code === "SH600519");
    assert.equal(
      results.length,
      0,
      "D 缺柱 → 该标的不产生候选（不得拿 D+1 判定挂到 D）",
    );
    assert.equal(summary.signals, 0, "缺 D → 零信号落库");
    // 缺 D 的标的应计入 missing_d 计数（degraded 语义显式标注，不虚造）
    assert.ok(
      (summary.missingD ?? 0) >= 1,
      "summary.missingD 应 ≥1（缺 D 标的显式计数）",
    );
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

test("T01 C01-1b：末行早于 D（停牌多日后扫描）→ 不用旧信号判定 D", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600000", name: "停牌股", list_date: "2000-01-01", is_st: 0 },
  ]);
  try {
    // 序列止于 D−1（无 D、无 D+1）→ 等价于「D 缺失」，不得用 D−1 的信号挂到 D
    const rows = crossSeries("2026-12-15");
    seedExplicit("SH600000", rows);
    const summary = runScan({ date: D, log: false });
    assert.equal(getScanResults(D, "ma_cross").filter((r) => r.code === "SH600000").length, 0);
    assert.equal(summary.signals, 0);
    assert.ok((summary.missingD ?? 0) >= 1, "末行早于 D → missing_d 计数");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- C01-2：时点稳定性：追加未来行不改变 D 输出 ----------

test("T01 C01-2：追加 D+1/D+2 未来行后重扫 D，输出与追加前完全一致", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedExplicit("SH600519", crossSeries(D));
    const before = runScan({ date: D, log: false });
    const rowsBefore = getScanResults(D);

    // 追加未来行（D+1、D+2），再重扫同一 D
    const more = crossSeries(D);
    more.push({ date: "2026-12-17", close: 11 }, { date: "2026-12-18", close: 12 });
    seedExplicit("SH600519", more);
    runScan({ date: D, log: false });
    const rowsAfter = getScanResults(D);

    const norm = (rs: typeof rowsBefore) =>
      rs.map((r) => ({ strategy: r.strategy, code: r.code, type: r.signal.type, date: r.date, close: r.signal.close })).sort((a, b) => `${a.strategy}${a.code}`.localeCompare(`${b.strategy}${b.code}`));
    assert.deepEqual(norm(rowsAfter), norm(rowsBefore), "追加未来行不得改变 D 的输出（时点稳定）");
    assert.equal(before.signals, rowsAfter.length || before.signals, "信号数时点稳定");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- C01-3：慢线 120 预热充足时与全历史判定一致 ----------

test("T01 C01-3：慢线 120（窗口 121 根）判定与全历史一致——窗口截断不改变信号", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    // 构造 150 根序列：前 140 根交替制造金叉/死叉（12 上/12 下循环），末 10 根上行收尾
    const rows: { date: string; close: number }[] = [];
    const end = Date.parse(`${D}T00:00:00Z`);
    let c = 10;
    for (let i = 0; i < 150; i++) {
      if (i < 140) {
        const phase = Math.floor(i / 12) % 2 === 0 ? 1 : -1;
        c = 10 + phase * (i % 12) * 0.05;
      } else {
        c = 10 + 0.05 * (i - 140 + 1);
      }
      rows.push({ date: new Date(end - (149 - i) * 86400000).toISOString().slice(0, 10), close: Math.round(c * 1000) / 1000 });
    }
    seedExplicit("SH600519", rows);

    // 注册慢线 120 的 ma_cross 参数
    const db = getDb();
    db.prepare(
      `INSERT INTO strategies (name, enabled, params_json, created_at, updated_at, status, params_version)
       VALUES ('ma_cross', 1, ?, ?, ?, 'active', 1)
       ON CONFLICT(name) DO UPDATE SET params_json = excluded.params_json, status = 'active', enabled = 1`,
    ).run(JSON.stringify({ fast: 5, slow: 120 }), new Date().toISOString(), new Date().toISOString());
    db.prepare("DELETE FROM strategies WHERE name = 'breakout'").run();

    // 截口 120 窗口（慢线 120 需要 ≥120 根预热 + 判定日）——用 runScan 默认窗口覆盖
    const summary = runScan({ date: D, window: 121, log: false });
    const rowsWindow = getScanResults(D);

    // 全历史口径：窗口拉满 160
    const summaryFull = runScan({ date: D, window: 400, log: false });
    const rowsFull = getScanResults(D);

    assert.equal(summary.scanned, summaryFull.scanned);
    assert.equal(rowsWindow.length, rowsFull.length, "慢线 120 在 121 根窗口下与全历史判定一致");
    const norm = (rs: typeof rowsFull) =>
      rs.map((r) => ({ strategy: r.strategy, code: r.code, type: r.signal.type })).sort((a, b) => `${a.strategy}${a.code}`.localeCompare(`${b.strategy}${b.code}`));
    assert.deepEqual(norm(rowsWindow), norm(rowsFull));
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- C01-4：预热不足 → 不判定，warmup_insufficient 计数 ----------

test("T01 C01-4：慢线 120 但只有 50 根历史 → 不判定（warmup_insufficient 计数，不虚造信号）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    // 50 根序列，末根在 D（有 D 柱）——慢线 120 预热不足
    const end = Date.parse(`${D}T00:00:00Z`);
    const rows = Array.from({ length: 50 }, (_, i) => ({
      date: new Date(end - (49 - i) * 86400000).toISOString().slice(0, 10),
      close: 10 + (i % 3) * 0.1,
    }));
    seedExplicit("SH600519", rows);
    const db = getDb();
    db.prepare(
      `INSERT INTO strategies (name, enabled, params_json, created_at, updated_at, status, params_version)
       VALUES ('ma_cross', 1, ?, ?, ?, 'active', 1)
       ON CONFLICT(name) DO UPDATE SET params_json = excluded.params_json, status = 'active', enabled = 1`,
    ).run(JSON.stringify({ fast: 5, slow: 120 }), new Date().toISOString(), new Date().toISOString());
    db.prepare("DELETE FROM strategies WHERE name = 'breakout'").run();

    const summary = runScan({ date: D, log: false });
    assert.equal(getScanResults(D).length, 0, "预热不足 → 不判定，不落库");
    assert.ok(
      (summary.warmupInsufficient ?? 0) >= 1,
      "summary.warmupInsufficient 应 ≥1（degraded 语义显式标注）",
    );
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- C01-5：缺交易日历 → 停止调度（CALENDAR_UNKNOWN） ----------

test("T01 C01-5：runScan 日历未知 → 抛 CALENDAR_UNKNOWN，不回退周一至五", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedExplicit("SH600519", crossSeries(D));
    // 注入「日历不可用」状态：tradeCalendarUnknown 注入（runScan options）
    assert.throws(
      () => runScan({ date: D, log: false, calendar: { available: false, reason: "侧车不可达" } } as Parameters<typeof runScan>[0]),
      /CALENDAR_UNKNOWN/,
      "日历未知 → 拒绝调度（422 CALENDAR_UNKNOWN 语义），不回退周一至五",
    );
    assert.equal(getScanResults(D).length, 0, "日历未知 → 零落库");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

// ---------- 窗口截断辅助函数（查询层先截日后分窗的可测性） ----------

test("T01：scanWindowCutoff 输出含 date ≤ D 的 SQL 截点语义；slowWindowOf 按参数算预热需求", () => {
  // scanWindowCutoff(D)：返回截断日期（≤ D）
  assert.equal(scanWindowCutoff("2026-12-16"), "2026-12-16");
  // slowWindowOf：ma_cross 慢线 120 → 需要 121 根（120 预热 + 判定日）
  assert.equal(slowWindowOf("ma_cross", { fast: 5, slow: 120 }), 121);
  // 默认参数：慢线 20 → 21 根
  assert.equal(slowWindowOf("ma_cross", {}), 21);
  assert.equal(slowWindowOf("breakout", { lookback: 20 }), 21);
  // 未知参数回退默认窗口
  assert.equal(slowWindowOf("ma_cross", {}), 21);
});

// ---------- C01 端到端：D 有柱正常判定不受截断影响 ----------

test("T01 回归：D 有柱时正常判定不变（截日不误伤正常路径）", () => {
  freshDb();
  process.env.AKSHARE_META_FILE = writeMetaFixture([
    { code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 },
  ]);
  try {
    seedExplicit("SH600519", crossSeries(D));
    const summary: RunScanSummary = runScan({ date: D, log: false });
    const rows = getScanResults(D, "ma_cross");
    assert.ok(rows.length >= 1, "D 有柱 → 金叉正常落库");
    assert.ok((summary.missingD ?? 0) === 0, "正常路径 missingD = 0");
    assert.ok((summary.warmupInsufficient ?? 0) === 0, "正常路径无 warmup 缺口");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});
