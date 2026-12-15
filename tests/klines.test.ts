import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb } from "../src/server/db.ts";
import { getStoredKlines, syncKlines } from "../src/server/klines.ts";

// 离线单测：不访问网络，直接往库里写两批数据验证增量逻辑
import { getDb } from "../src/server/db.ts";

function upsertRow(code: string, date: string, close: number) {
  getDb()
    .prepare(
      `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(code, date) DO UPDATE SET close = excluded.close, updated_at = excluded.updated_at`,
    )
    .run(code, date, close, close + 0.1, close - 0.1, close, 1000, "tencent", new Date().toISOString());
}

beforeEach(() => {
  closeDb();
  openDb({ file: ":memory:" });
});

test("日K：按 (code, date) 存储与读取", () => {
  upsertRow("SH510500", "2026-12-10", 6.5);
  upsertRow("SH510500", "2026-12-11", 6.6);
  upsertRow("HK00700", "2026-12-11", 350);
  const rows = getStoredKlines("SH510500");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].date, "2026-12-10");
  assert.equal(rows[1].close, 6.6);
  assert.equal(getStoredKlines("HK00700").length, 1);
});

test("日K：同日期覆盖更新（收盘价变化）", () => {
  upsertRow("SH510500", "2026-12-10", 6.5);
  upsertRow("SH510500", "2026-12-10", 6.55);
  const rows = getStoredKlines("SH510500");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].close, 6.55);
});

test("日K：数据超过 limit 时返回最近 N 根且按日期升序", () => {
  // 预置 30 根日K（2026-01-01 ~ 2026-01-30），只取最近 10 根
  const total = 30;
  const limit = 10;
  for (let i = 0; i < total; i++) {
    const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    upsertRow("SH510500", date, 1 + i);
  }
  const rows = getStoredKlines("SH510500", limit);
  assert.equal(rows.length, limit);
  // 必须是最近的 N 根（2026-01-21 ~ 2026-01-30），而不是库内最早的 N 根
  assert.equal(rows[0].date, "2026-01-21");
  assert.equal(rows[limit - 1].date, "2026-01-30");
  // 且按日期升序返回
  for (let i = 1; i < rows.length; i++) {
    assert.ok(rows[i - 1].date < rows[i].date, `日期应升序：${rows[i - 1].date} < ${rows[i].date}`);
  }
});

test("日K：数据不超过 limit 时返回全部并按日期升序", () => {
  for (let i = 0; i < 5; i++) {
    const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    upsertRow("SH510500", date, 1 + i);
  }
  const rows = getStoredKlines("SH510500", 10);
  assert.equal(rows.length, 5);
  assert.equal(rows[0].date, "2026-01-01");
  assert.equal(rows[4].date, "2026-01-05");
});

test("日K：syncKlines 对非法代码报错", async () => {
  await assert.rejects(() => syncKlines("BAD_CODE_1"), /无效的股票代码/);
});
