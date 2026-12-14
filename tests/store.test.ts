import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb } from "../src/server/db.ts";
import * as positions from "../src/server/positions.ts";
import * as watchlist from "../src/server/watchlist.ts";
import { HttpError } from "../src/shared/codes.ts";

beforeEach(() => {
  closeDb();
  openDb({ file: ":memory:" });
});

test("持仓：增删改查", () => {
  const p = positions.createPosition({
    code: "SH510500",
    quantity: 1000,
    costPrice: 6.2,
    buyDate: "2026-01-15",
    note: "底仓",
  });
  assert.equal(p.code, "SH510500");
  assert.equal(p.quantity, 1000);
  assert.equal(p.buyDate, "2026-01-15");

  const updated = positions.updatePosition(p.id, { quantity: 2000, costPrice: 6.0 });
  assert.equal(updated.quantity, 2000);
  assert.equal(updated.costPrice, 6.0);
  assert.equal(updated.buyDate, "2026-01-15");

  const all = positions.listPositions();
  assert.equal(all.length, 1);

  const del = positions.deletePosition(p.id);
  assert.equal(del.deleted, 1);
  assert.equal(positions.listPositions().length, 0);
});

test("持仓：代码自动规范化", () => {
  const p = positions.createPosition({ code: "700", quantity: 100, costPrice: 300 });
  assert.equal(p.code, "HK00700");
});

test("持仓：校验非法输入", () => {
  assert.throws(() => positions.createPosition({ code: "XX123", quantity: 1, costPrice: 1 }), HttpError);
  assert.throws(() => positions.createPosition({ code: "SH510500", quantity: 0, costPrice: 1 }), HttpError);
  assert.throws(() => positions.createPosition({ code: "SH510500", quantity: 1, costPrice: -1 }), HttpError);
  assert.throws(
    () => positions.createPosition({ code: "SH510500", quantity: 1, costPrice: 1, buyDate: "2026/01/01" }),
    HttpError,
  );
});

test("持仓：删除不存在的 id 抛 404", () => {
  assert.throws(() => positions.deletePosition(9999), (e) => e instanceof HttpError && e.status === 404);
});

test("自选：添加去重、按代码或 id 删除", () => {
  const w = watchlist.addWatch("SZ000651", "格力电器");
  assert.equal(w.code, "SZ000651");
  assert.throws(() => watchlist.addWatch("SZ000651"), HttpError);

  watchlist.updateWatchName("SZ000651", "格力电器股份");
  const list = watchlist.listWatchlist();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "格力电器股份");

  assert.equal(watchlist.removeWatch("SZ000651").deleted, 1);
  assert.equal(watchlist.listWatchlist().length, 0);

  const w2 = watchlist.addWatch("USAAPL");
  assert.equal(watchlist.removeWatch(w2.id).deleted, 1);
});
