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

test("日K：syncKlines 对非法代码报错", async () => {
  await assert.rejects(() => syncKlines("BAD_CODE_1"), /无效的股票代码/);
});
