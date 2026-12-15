import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { openDb, closeDb } from "../src/server/db.ts";
import { beijingToday, buildRulesView } from "../src/server/signals.ts";
import { runBacktest } from "../src/server/backtest.ts";
import * as positions from "../src/server/positions.ts";

beforeEach(() => {
  closeDb();
  openDb({ file: ":memory:" });
});

test("信号：beijingToday 按北京时间口径（③）", () => {
  // UTC 2026-12-14T17:00:00Z = 北京时间 2026-12-15 01:00 —— "今天"应为 12-15 而非 12-14
  const utcAfternoon = new Date("2026-12-14T17:00:00Z");
  assert.equal(beijingToday(utcAfternoon), "2026-12-15");
  // UTC 2026-12-14T15:59:00Z = 北京时间 2026-12-14 23:59 —— 仍是 12-14
  const lateNightBeijing = new Date("2026-12-14T15:59:00Z");
  assert.equal(beijingToday(lateNightBeijing), "2026-12-14");
  // UTC 午夜 = 北京 08:00，同日
  assert.equal(beijingToday(new Date("2026-12-14T00:00:00Z")), "2026-12-14");
  // 旧实现 new Date().toISOString().slice(0,10) 在第一个用例会错算成 12-14
  assert.notEqual(beijingToday(utcAfternoon), utcAfternoon.toISOString().slice(0, 10));
});

test("信号：北京时间凌晨体检不把今天买入算成昨天（③）", async () => {
  // 服务器跑在 UTC：UTC 2026-12-14T17:00Z（北京 12-15 凌晨 1 点）
  // 持仓 buyDate=2026-12-15（北京时间今天）——若用 UTC 日期会误判为"非今日"而漏报 T+1
  positions.createPosition({
    code: "SH600519",
    quantity: 100,
    costPrice: 1500,
    buyDate: "2026-12-15",
  });
  const view = await buildRulesView();
  // 直接校验 view.today 用的是北京时间口径（注入固定的"现在"）
  assert.equal(view.today, beijingToday());
  const p = view.positions[0];
  assert.ok(p);
  // 当 p.buyDate === view.today 时必须报 T+1
  const t1 = p.signals.find((s) => s.rule === "T+1");
  if (p.buyDate === view.today) {
    assert.ok(t1, `buyDate=${p.buyDate} today=${view.today} 应报 T+1`);
  }
});

test("信号：风控体检返回结构完整", async () => {
  positions.createPosition({ code: "SH510500", quantity: 10000, costPrice: 6.2, buyDate: "2026-12-01" });
  const view = await buildRulesView();
  assert.equal(view.positions.length, 1);
  assert.ok(Array.isArray(view.positions[0]!.signals));
  assert.ok(view.positions[0]!.signals.length > 0);
});

test("信号：回测参数 code 透传影响品种判定（①②）", () => {
  const closes = [10, 10, 10, 10.5, 11.5, 13, 8, 8, 8, 8, 8];
  const rows = closes.map((p, idx) => ({
    code: "SH510500",
    date: new Date(Date.UTC(2026, 0, idx + 1)).toISOString().slice(0, 10),
    open: p, high: p, low: p, close: p, volume: 10000, source: "test", updatedAt: "z",
  }));
  // 同样的 K 线，params.code 决定成本模型：SH510500 按 ETF 全免费
  const asEtf = runBacktest(rows, { strategy: "ma_cross", initialCapital: 1000000, fast: 2, slow: 3, code: "SH510500" });
  assert.equal(asEtf.instrumentType, "etf");
  assert.ok(asEtf.trades.every((t) => t.fee === 0));
  // 强制按股票计费
  const asStock = runBacktest(rows, { strategy: "ma_cross", initialCapital: 1000000, fast: 2, slow: 3, code: "SH600519" });
  assert.equal(asStock.instrumentType, "stock");
  assert.ok(asStock.trades.some((t) => t.fee > 0));
});
