/**
 * 加急修复令 B2-B6 回归锁（从 4cfec3c 受控修复）
 * ================================
 * B2 月频双检固定 8/16（快照 limit=20 不得作为买入回合上限/不覆盖双检）；
 * B3 交易日历注入（休市日不判停牌/零 SUSPENDED；专项 2021-06-14 端午；不可得 fail-closed）；
 * B4 preloaded qfq 行注入（引擎实际消费 qfq 价；qfq-vs-raw 破坏测试；fail-closed 禁回退）；
 * B5 executedFills 分栏（实际成交子集；buyDates 只从实际买入成交生成）；
 * B6 首笔至少 200 股（25% 权益整手取整受现金约束，不要求恰好 200）。
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  executeRun,
  canonicalJson,
  EXEC_MONTHLY_ROUND_CAP,
  EXEC_MONTHLY_TOTAL_CAP,
  type ExecutionInput,
  type PreloadedKlineRow,
  type TradingCalendar,
} from "../src/server/execution/engine.ts";
import {
  freshMigratedDb,
  seededCostRuleId,
  seededRulesVersionId,
  insertKlines,
  insertCostRule,
  insertRulesVersion,
  seedRevision,
  seedSnapshot,
  day,
  sha256Hex,
} from "./execution-helpers.ts";
import type { Database } from "better-sqlite3";

function baseInput(db: Database, o: Partial<ExecutionInput>): ExecutionInput {
  return {
    db,
    snapshotId: "snap-b23456",
    revisionId: seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' }),
    costId: seededCostRuleId(db, "etf-w3"),
    rulesId: seededRulesVersionId(db),
    engineId: "execution-v1",
    code: "SH510300",
    strategy: "ma_cross",
    initialCapital: 10000,
    count: 250,
    ...o,
  };
}

/** 注入 strategies 行避免 VERSION_CHANGED（默认 revision params_version=1） */
function registerStrategy(db: Database): void {
  db.prepare(
    `INSERT OR IGNORE INTO strategies (name, enabled, params_json, created_at, updated_at, params_version) VALUES ('ma_cross', 1, '{"fast":2,"slow":3}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)`,
  ).run();
}

// ---------------------------------------------------------------------------
// B2：月频双检固定 8/16；rules_version 快照 limit=20 不得当买入回合上限
// ---------------------------------------------------------------------------

test("B2：月频双检固定契约值=8/16（EXEC_MONTHLY_ROUND_CAP/EXEC_MONTHLY_TOTAL_CAP）", () => {
  assert.equal(EXEC_MONTHLY_ROUND_CAP, 8, "买入回合上限固定 8/月（W3 口径）");
  assert.equal(EXEC_MONTHLY_TOTAL_CAP, 16, "月总成交笔数上限固定 16/月（W3 口径）");
});

test("B2：rules_version 快照 limit=20 仍不得突破 8/16——单月第 9 回合买入必须 MONTHLY_CAP 拒单", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    // 25 天 flat 10 元：隔日买/卖在同月构造 8 完整回合，第 9 回合买入触顶
    insertKlines(db, Array.from({ length: 25 }, (_, i) => day("SH510300", `2026-03-${String(i + 1).padStart(2, "0")}`)));
    // 快照显式写 limit=20（旧实现会以快照值 20 当回合上限 → 第 9 回合放行 → 本断言红）
    const snapshot = insertRulesVersion(
      db,
      "v-b2-limit20",
      canonicalJson({
        max_monthly_trades: { enabled: true, params: { limit: 20 } },
      }),
    );
    const script: Record<string, ("buy" | "exit")[]> = {};
    for (let i = 1; i <= 25; i++) script[`2026-03-${String(i).padStart(2, "0")}`] = i % 2 === 1 ? ["buy"] : ["exit"];
    const res = executeRun(baseInput(db, { rulesId: snapshot, signalScript: script }));
    const capReject = res.fills.find((f) => f.rejectReason === "MONTHLY_CAP");
    assert.ok(capReject, "limit=20 快照下单月第 9 回合买入仍必须拒 MONTHLY_CAP（8 固定，不被 20 覆盖）");
    const buyRounds = res.executedFills.filter((f) => f.action === "buy").length;
    assert.ok(buyRounds <= 8, `单月买入回合 ≤8（实际 ${buyRounds}）——快照 limit=20 不得抬高上限`);
  } finally {
    db.close();
  }
});

test("B2：快照 enabled=false → 双口径一并放开（回读守护同源语义保留）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    insertKlines(db, Array.from({ length: 25 }, (_, i) => day("SH510300", `2026-03-${String(i + 1).padStart(2, "0")}`)));
    const snapshot = insertRulesVersion(
      db,
      "v-b2-disabled",
      canonicalJson({ max_monthly_trades: { enabled: false, params: { limit: 20 } } }),
    );
    const script: Record<string, ("buy" | "exit")[]> = {};
    for (let i = 1; i <= 25; i++) script[`2026-03-${String(i).padStart(2, "0")}`] = i % 2 === 1 ? ["buy"] : ["exit"];
    const res = executeRun(baseInput(db, { rulesId: snapshot, signalScript: script }));
    assert.ok(!res.fills.some((f) => f.rejectReason === "MONTHLY_CAP"), "enabled=false 不得拒 MONTHLY_CAP");
    const buyRounds = res.executedFills.filter((f) => f.action === "buy").length;
    assert.ok(buyRounds > 8, `禁用后突破 8 回合上限（实际 ${buyRounds}）`);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// B3：交易日历注入——休市日不判停牌/零 SUSPENDED；端午 2021-06-14 专项；fail-closed
// ---------------------------------------------------------------------------

/** 合成日历：给定日期集合（升序）+ digest（引擎复算口径：canonicalJson({source,windowStart,windowEnd,dates}) SHA-256） */
function makeCalendar(dates: string[], source = "test-synthetic-calendar"): TradingCalendar {
  const cal = {
    source,
    windowStart: dates[0]!,
    windowEnd: dates[dates.length - 1]!,
    dates: [...dates].sort(),
  };
  return { ...cal, digest: sha256Hex(canonicalJson(cal)) };
}

test("B3：休市日不进主循环—— injected 日历剔除中间日后，该日零 fill（无 SUSPENDED、无净值点）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    // 6 天连续日历日 K 线（03-01..03-06），其中 03-04 在日历上为休市日（剔除）
    insertKlines(
      db,
      Array.from({ length: 6 }, (_, i) => day("SH510300", `2026-03-0${i + 1}`)),
    );
    const cal = makeCalendar(["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-05", "2026-03-06"]);
    // 脚本：03-03 收盘 buy → 03-04（休市）本应无操作；03-05 交易日买入成交
    const script: Record<string, ("buy" | "exit")[]> = { "2026-03-03": ["buy"], "2026-03-05": ["buy"] };
    const res = executeRun(baseInput(db, { preloadedRows: rowsFromDb(db, "SH510300"), asOf: "2026-03-06", tradingCalendar: cal, signalScript: script, count: 6 }));
    assert.equal(
      res.fills.filter((f) => f.tradeDate === "2026-03-04").length,
      0,
      "休市日不得产生任何 fill（旧实现/无日历会按日历日推进）",
    );
    assert.ok(!res.fills.some((f) => f.rejectReason === "SUSPENDED" && f.tradeDate === "2026-03-04"), "休市日不得判停牌");
    assert.ok(res.executedFills.some((f) => f.action === "buy" && f.tradeDate === "2026-03-05"), "交易日 03-05 买入正常成交");
    assert.equal(res.calendarSource, "test-synthetic-calendar");
    assert.equal(res.calendarDigest, cal.digest);
  } finally {
    db.close();
  }
});

test("B3：交易日但无 K 线行 → 仍 SUSPENDED（停牌语义保留，不因日历放宽）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    // 03-04 交易日但在库内无 K 线（停牌日）：日历含 03-04，preloaded 缺该行 → SUSPENDED 语义保留
    const rows: PreloadedKlineRow[] = [
      ...Array.from({ length: 3 }, (_, i) => qfqRow(`2026-03-0${i + 1}`, 10)),
      qfqRow("2026-03-05", 10),
      qfqRow("2026-03-06", 10),
    ];
    const cal = makeCalendar(["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06"]);
    const script: Record<string, ("buy" | "exit")[]> = { "2026-03-03": ["buy"], "2026-03-04": ["buy"] };
    const res = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-06", tradingCalendar: cal, signalScript: script, count: 5 }));
    const susp = res.fills.find((f) => f.rejectReason === "SUSPENDED");
    assert.ok(susp, "交易日但无 K 线行必须仍拒 SUSPENDED（停牌语义保留）");
    assert.equal(susp!.tradeDate, "2026-03-04");
  } finally {
    db.close();
  }
});

test("B3：preloaded 路径缺 tradingCalendar → fail-closed（CALENDAR_REQUIRED）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    const rows = [qfqRow("2026-03-01", 10), qfqRow("2026-03-02", 10)];
    assert.throws(
      () => executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-02", count: 2 })),
      /CALENDAR_REQUIRED/,
      "preloaded 无日历必须 fail-closed（禁工作日近似）",
    );
  } finally {
    db.close();
  }
});

test("B3：calendar digest 篡改 → fail-closed（CALENDAR_DIGEST_MISMATCH）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    const rows = [qfqRow("2026-03-01", 10), qfqRow("2026-03-02", 10)];
    const cal = { ...makeCalendar(["2026-03-01", "2026-03-02"]), digest: "deadbeef" };
    assert.throws(
      () => executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-02", count: 2, tradingCalendar: cal })),
      /CALENDAR_DIGEST_MISMATCH/,
      "不可冻结日历拒绝执行",
    );
  } finally {
    db.close();
  }
});

test("B3 专项：2021-06-14 端午休市——注入日历后该日零 fill 零 SUSPENDED（休市≠停牌）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2021-06-18");
    // 窗口含端午前后交易日（06-11 周五、06-14 端午休市、06-15..06-18 交易日）
    const tradeDays = ["2021-06-07", "2021-06-08", "2021-06-09", "2021-06-10", "2021-06-11", "2021-06-15", "2021-06-16", "2021-06-17", "2021-06-18"];
    const rows = tradeDays.map((d) => qfqRow(d, 10));
    const cal = makeCalendar(tradeDays, "test-dragonboat-calendar");
    // 信号：06-11 收盘 buy（下一交易日应为 06-15，06-14 端午休市不得产生任何 fill）
    const script: Record<string, ("buy" | "exit")[]> = { "2021-06-11": ["buy"] };
    const res = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2021-06-18", tradingCalendar: cal, signalScript: script, count: 9 }));
    assert.equal(
      res.fills.filter((f) => f.tradeDate === "2021-06-14").length,
      0,
      "端午休市日 2021-06-14 不得产生任何 fill",
    );
    assert.ok(!res.fills.some((f) => f.rejectReason === "SUSPENDED"), "休市日不得生成 SUSPENDED 零股拒单");
    assert.ok(res.executedFills.some((f) => f.action === "buy" && f.tradeDate === "2021-06-15"), "端午后首个交易日 06-15 买入成交");
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// B4：preloaded qfq 注入——引擎实际消费 qfq 价；qfq-vs-raw 破坏测试；fail-closed
// ---------------------------------------------------------------------------

/** qfq preloaded 行构造：raw=close、qfqPrice 独立指定（引擎消费 qfqPrice 口径） */
function qfqRow(date: string, close: number, qfqPrice?: number, rawOpenHighLow?: { open?: number; high?: number; low?: number }): PreloadedKlineRow {
  const open = rawOpenHighLow?.open ?? close;
  return {
    date,
    open,
    high: rawOpenHighLow?.high ?? open,
    low: rawOpenHighLow?.low ?? open,
    close,
    qfqPrice: qfqPrice ?? close,
  };
}

function rowsFromDb(db: Database, code: string): PreloadedKlineRow[] {
  const rows = db.prepare(`SELECT date, open, high, low, close FROM kline_day WHERE code = ? ORDER BY date`).all(code) as {
    date: string;
    open: number;
    high: number;
    low: number;
    close: number;
  }[];
  return rows.map((r) => ({ date: r.date, open: r.open, high: r.high, low: r.low, close: r.close, qfqPrice: r.close }));
}

test("B4：preloaded qfq 行注入——引擎实际消费 qfq 价（结果 provenance 齐：priceBasis/rowCount/inputRowsDigest/asOf）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    // 窗口 4 根；fast=2/slow=3 均线需 3 根才有信号，窗口内不触发算法信号，用脚本控制信号面
    const rows = [
      qfqRow("2026-02-26", 10, 5),
      qfqRow("2026-02-27", 10, 5),
      qfqRow("2026-02-28", 10, 5),
      ...["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04"].map((d) => qfqRow(d, 10, 5)),
    ];
    const cal = makeCalendar(["2026-02-26", "2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04"]);
    const script: Record<string, ("buy" | "exit")[]> = { "2026-03-01": ["buy"] };
    const res = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-04", tradingCalendar: cal, signalScript: script, count: 7 }));
    assert.equal(res.dataSource, "preloaded");
    assert.equal(res.priceBasis, "qfq");
    assert.equal(res.rowCount, 7);
    assert.equal(res.asOf, "2026-03-04");
    assert.equal(res.inputRowsDigest, sha256Hex(canonicalJson(rows)), "inputRowsDigest=rows canonical SHA-256（逐组对账依据）");
    assert.ok(res.calendarSource && res.calendarDigest, "日历 provenance 随结果暴露");
    const buy = res.executedFills.find((f) => f.action === "buy")!;
    assert.ok(buy, "买入成交");
    assert.equal(buy.price, 5.01, "成交价必须按 qfq 价（5×(1+0.002)=5.01），旧实现读 live 表 raw=10 → 红");
  } finally {
    db.close();
  }
});

test("B4 qfq-vs-raw 破坏测试：adj_factor 极端值拉开 raw 与 qfq——结果只随 qfq 变，与 raw 无关", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    // 同一 raw 序列（100 元）在库；preloaded 喂 qfq=1 元（factor 0.01 极端拉开）。
    // 首行 qfqPrice 用 close=1（open=1）——消费 qfqPrice/close 比例整体缩放 OHLC。
    insertKlines(
      db,
      Array.from({ length: 4 }, (_, i) => day("SH510300", `2026-03-0${i + 1}`, { open: 100, high: 100, low: 100, close: 100 })),
    );
    const rows = Array.from({ length: 4 }, (_, i) => qfqRow(`2026-03-0${i + 1}`, 1, 1, { open: 1, high: 1, low: 1 }));
    const cal = makeCalendar(["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04"]);
    const script: Record<string, ("buy" | "exit")[]> = { "2026-03-01": ["buy"], "2026-03-03": ["exit"] };
    const res = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-04", tradingCalendar: cal, signalScript: script, count: 4 }));
    const buy = res.executedFills.find((f) => f.action === "buy")!;
    const sell = res.executedFills.find((f) => f.action === "sell")!;
    assert.equal(buy.price, Math.round(1.002 * 100) / 100, "买入价=qfq 价×(1+0.002)（round2 后=qfq 口径）——若引擎回退 raw=100 则此断言红");
    assert.equal(sell.price, Math.round(0.998 * 100) / 100, "卖出价=qfq 价×(1-0.002)（round2 后=qfq 口径）");
    // 结果独立于库内 raw：把库内 raw 改为 999 后重跑同 preloaded → 结果逐字段一致
    db.prepare(`UPDATE kline_day SET open=999, high=999, low=999, close=999 WHERE code='SH510300'`).run();
    const res2 = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-04", tradingCalendar: cal, signalScript: script, count: 4 }));
    assert.equal(sha256Hex({ fills: res2.fills, equity: res2.equity }), sha256Hex({ fills: res.fills, equity: res.equity }), "结果只随 preloaded qfq 行变，与库内 raw 无关");
  } finally {
    db.close();
  }
});

test("B4 fail-closed：preloaded 行数不足 count → PRELOADED_ROWS_SHORT（禁降级读表）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    // 库内故意放足 250 根（旧实现降级路径可用）——preloaded 只给 2 根必须拒跑
    insertKlines(
      db,
      Array.from({ length: 250 }, (_, i) =>
        day("SH510300", new Date(Date.UTC(2026, 2, 1) + i * 86400000).toISOString().slice(0, 10)),
      ),
    );
    const rows = [qfqRow("2026-03-01", 10), qfqRow("2026-03-02", 10)];
    assert.throws(
      () => executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-02", count: 250, tradingCalendar: makeCalendar(["2026-03-01", "2026-03-02"]) })),
      /PRELOADED_ROWS_SHORT/,
    );
  } finally {
    db.close();
  }
});

test("B4 fail-closed：preloaded 缺 qfqPrice → PRELOADED_PRICE_BASIS_MISSING（口径不明不回退原始价）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    const bad = [{ date: "2026-03-01", open: 10, high: 10, low: 10, close: 10, qfqPrice: 0 }] as unknown as PreloadedKlineRow[];
    assert.throws(
      () => executeRun(baseInput(db, { preloadedRows: bad, asOf: "2026-03-01", tradingCalendar: makeCalendar(["2026-03-01"]) })),
      /PRELOADED_PRICE_BASIS_MISSING/,
    );
  } finally {
    db.close();
  }
});

test("B4 fail-closed：preloaded 行序乱 → PRELOADED_ROWS_UNORDERED；含 as_of 后行 → PRELOADED_ROWS_BEYOND_AS_OF", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    const unordered = [qfqRow("2026-03-02", 10), qfqRow("2026-03-01", 10)];
    assert.throws(
      () => executeRun(baseInput(db, { preloadedRows: unordered, asOf: "2026-03-02", count: 2, tradingCalendar: makeCalendar(["2026-03-01", "2026-03-02"]) })),
      /PRELOADED_ROWS_UNORDERED/,
    );
    const beyond = [qfqRow("2026-03-01", 10), qfqRow("2026-03-03", 10)];
    assert.throws(
      () => executeRun(baseInput(db, { preloadedRows: beyond, asOf: "2026-03-02", count: 2, tradingCalendar: makeCalendar(["2026-03-01", "2026-03-03"]) })),
      /PRELOADED_ROWS_BEYOND_AS_OF/,
    );
  } finally {
    db.close();
  }
});

test("B4：不传 preloadedRows 时行为不变（冻结/活表路径回归兼容）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    insertKlines(db, Array.from({ length: 3 }, (_, i) => day("SH510300", `2026-03-0${i + 1}`)));
    const script: Record<string, ("buy" | "exit")[]> = { "2026-03-01": ["buy"] };
    const res = executeRun(baseInput(db, { signalScript: script }));
    assert.equal(res.dataSource, "live");
    assert.equal(res.priceBasis, "raw");
    assert.equal(res.inputRowsDigest, null);
    assert.equal(res.rowCount, null);
    assert.equal(res.asOf, null);
    assert.equal(res.calendarSource, null);
    assert.equal(res.calendarDigest, null);
    assert.ok(res.executedFills.length > 0, "executedFills 在 live 路径同样分栏");
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// B5：executedFills 分栏——实际成交子集；buyDates 只从实际买入成交生成
// ---------------------------------------------------------------------------

test("B5：executedFills=rejectReason 空且 shares>0 的子集；rejects 独立分栏；零股占位不混入", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    // 03-02 缺行（交易日历在案=交易日，K 线缺行=停牌拒单零股占位）：
    // 信号 03-01 收盘 buy → 03-02 开盘 tryBuy 命中缺行日 → SUSPENDED 占位 → 03-03 重试成交
    const rows: PreloadedKlineRow[] = [qfqRow("2026-03-01", 10), qfqRow("2026-03-03", 10)];
    const cal = makeCalendar(["2026-03-01", "2026-03-02", "2026-03-03"]);
    const script: Record<string, ("buy" | "exit")[]> = { "2026-03-01": ["buy"] };
    const res = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-03", tradingCalendar: cal, signalScript: script, count: 2 }));
    assert.ok(res.fills.some((f) => f.rejectReason === "SUSPENDED"), "fills 保留零股拒单占位（兼容审计事件流）");
    for (const f of res.executedFills) {
      assert.ok(f.rejectReason == null && f.shares > 0, "executedFills 每行 rejectReason 空且 shares>0");
    }
    assert.equal(res.rejects.length, res.fills.filter((f) => f.rejectReason != null).length, "rejects=rejectReason 非空子集");
    // buyDates 只从实际买入成交生成（主跑口径，此处锁引擎侧语义：executedFills 买入日）
    const buyDates = res.executedFills.filter((f) => f.action === "buy").map((f) => f.tradeDate);
    assert.ok(!buyDates.includes("2026-03-02"), "拒单日不得进 buyDates");
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// B6：首笔「至少 200 股」——25% 预算不足一手但现金可承受时仍按 firstLot 成交
// ---------------------------------------------------------------------------

test("B6：25% 权益预算不足 200 股、现金充裕 → 首笔仍成交 200 股（不拒单不缩为零）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    // 现金 10000、价 10 元：25% 权益=2500 → 250 股 ≥200，常规路径；构造高价 240 元：
    // 25% 权益按首手取整 = floor(2500/240/100)*100=200 股以下时至少 200 股
    const rows = [qfqRow("2026-03-01", 240, 240), qfqRow("2026-03-02", 240, 240), qfqRow("2026-03-03", 240, 240)];
    const cal = makeCalendar(["2026-03-01", "2026-03-02", "2026-03-03"]);
    const script: Record<string, ("buy" | "exit")[]> = { "2026-03-01": ["buy"] };
    // initialCapital=50000：25%=12500 → 预算 12500/240≈52 手→52*100=5200 股 ≥200（常规）
    // 关键场景：25% 预算 < 一手金额（50000*0.25=12500 < 240*100=24000？否）。
    // 用 initialCapital=8000：25%=2000 < 24000（一手金额）→ 旧实现若无 max(firstLot,…) 会缩到 0；
    // 现实现 max(firstLot, …) 保证至少 200 股（200*240*1.002≈48096 > 8000 现金不足 → INSUFFICIENT_CASH）。
    // 因此「至少 200 股」仅在现金可承受时有意义：用 initialCapital=60000、价 300：
    // 25%=15000 < 一手 30000 → floor 链路得 0，max(firstLot,0)=200 → 200*300*1.002≈60120 > 60000
    // → 现金不够时 INSUFFICIENT_CASH（正确 fail 行为）。本测试用现金可承受边界：
    // initialCapital=70000、价 300：25%=17500 < 30000 → 至少 200 股=60120 ≤ 70000 → 成交 200 股。
    const rowsHigh = [
      qfqRow("2026-02-27", 300, 300),
      qfqRow("2026-02-28", 300, 300),
      qfqRow("2026-03-01", 300, 300),
      qfqRow("2026-03-02", 300, 300),
      qfqRow("2026-03-03", 300, 300),
    ];
    const calHigh = makeCalendar(["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02", "2026-03-03"]);
    const res = executeRun(
      baseInput(db, { preloadedRows: rowsHigh, asOf: "2026-03-03", tradingCalendar: calHigh, signalScript: script, count: 5, initialCapital: 70000 }),
    );
    const buy = res.executedFills.find((f) => f.action === "buy");
    assert.ok(buy, "现金可承受时必须成交（不拒 INSUFFICIENT_CASH）");
    assert.equal(buy!.shares, 200, "25% 预算不足一手 → 首笔按至少 200 股成交（B6 口径，不要求恰好/不为零）");
  } finally {
    db.close();
  }
});

test("B6 回归锁：25% 预算充足 → 按整手取整（1200 股@10 元=12000 预算 2500→200 股基准不变）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-03-31");
    const rows = [qfqRow("2026-03-01", 10), qfqRow("2026-03-02", 10), qfqRow("2026-03-03", 10)];
    const cal = makeCalendar(["2026-03-01", "2026-03-02", "2026-03-03"]);
    const script: Record<string, ("buy" | "exit")[]> = { "2026-03-01": ["buy"] };
    const res = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-03", tradingCalendar: cal, signalScript: script, count: 3, initialCapital: 10000 }));
    const buy = res.executedFills.find((f) => f.action === "buy")!;
    assert.equal(buy.shares, 200, "10000×25%=2500 → floor(2500/10.02/100)*100=200 股（整手取整语义不变）");
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// B3 二轮重做（PM 阻塞 1/2）：跨休市离场不假停牌；日历来自权威交易日；节后案例
// ---------------------------------------------------------------------------

/** PM 复现场景：2021-06-10 买入、06-11 收盘离场，日历不含 06-14（端午），06-15 卖出 */
test("B3-R2a：pendingExit 跨端午（06-11 信号→06-15 成交）只成交、不 SUSPENDED（PM 复现锁）", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2021-06-18");
    const tradeDays = ["2021-06-07", "2021-06-08", "2021-06-09", "2021-06-10", "2021-06-11", "2021-06-15", "2021-06-16", "2021-06-17", "2021-06-18"];
    const rows = tradeDays.map((d) => qfqRow(d, 10));
    const cal = makeCalendar(tradeDays, "test-authority-dragonboat");
    const script: Record<string, ("buy" | "exit")[]> = { "2021-06-10": ["buy"], "2021-06-11": ["exit"] };
    const res = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2021-06-18", tradingCalendar: cal, signalScript: script, count: 9 }));
    const susp = res.rejects.filter((f) => f.rejectReason === "SUSPENDED");
    assert.equal(susp.length, 0, `跨端午离场不得产生任何 SUSPENDED（旧实现 06-15 既成交又留痕假停牌——实际 ${JSON.stringify(susp.map((s) => s.tradeDate))}）`);
    const sell = res.executedFills.find((f) => f.action === "sell");
    assert.ok(sell && sell.tradeDate === "2021-06-15", "06-11 离场信号应顺延至节后首个交易日 06-15 成交");
  } finally {
    db.close();
  }
});

/** 阻塞 2：2026-10-02/05/06/07 国庆休市，不得因单码（HK00700）K 线污染变成交易日 */
test("B3-R2b：权威日历不含 2026-10-02..07（国庆）——单码 K 线不得污染日历（合成验证）", () => {
  // 权威日历构建语义：来自 data.tradeDates()（akshare tool_trade_date_hist），
  // 不是 kline_day 并集。此处用合成日历锁引擎行为：国庆 4 日不在日历 → 引擎即便
  // 被喂了这几天的行也不推进、不留痕。
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2026-10-09");
    // 行含国庆 4 日（模拟 kline_day 并集污染面），但权威日历不含
    const allDays = ["2026-09-30", "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09"];
    const rows = allDays.map((d) => qfqRow(d, 10));
    const authorityDays = allDays.filter((d) => !["2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07"].includes(d));
    const cal = makeCalendar(authorityDays, "test-authority-national");
    const script: Record<string, ("buy" | "exit")[]> = { "2026-09-30": ["buy"] };
    const res = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-10-09", tradingCalendar: cal, signalScript: script, count: 8 }));
    for (const holiday of ["2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07"]) {
      assert.equal(res.fills.filter((f) => f.tradeDate === holiday).length, 0, `国庆休市日 ${holiday} 不得产生任何 fill（即便行在）`);
    }
    assert.ok(res.executedFills.some((f) => f.action === "buy" && f.tradeDate === "2026-10-08"), "节后首个交易日 10-08 买入成交");
  } finally {
    db.close();
  }
});

/** 阻塞 3：真实交易日缺 K 线仍必须 SUSPENDED（2021-09-22 节后案例：交易日但停牌） */
test("B3-R2c：真实交易日缺 K 线仍 SUSPENDED（2021-09-22 案例合成）+ 无日历不假留痕", () => {
  const db = freshMigratedDb();
  try {
    registerStrategy(db);
    seedSnapshot(db, "snap-b23456", "2021-09-24");
    // 权威日历：09-22 是交易日（中秋后），但该标的无行（停牌）
    const tradeDays = ["2021-09-17", "2021-09-22", "2021-09-23", "2021-09-24"];
    const rows: PreloadedKlineRow[] = [qfqRow("2021-09-17", 10), qfqRow("2021-09-23", 10), qfqRow("2021-09-24", 10)];
    const cal = makeCalendar(tradeDays, "test-authority-midautumn");
    const script: Record<string, ("buy" | "exit")[]> = { "2021-09-17": ["buy"] };
    const res = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2021-09-24", tradingCalendar: cal, signalScript: script, count: 3 }));
    const susp = res.rejects.filter((f) => f.rejectReason === "SUSPENDED");
    assert.ok(susp.length > 0, "交易日 09-22 缺 K 线必须 SUSPENDED（停牌语义保留）");
    assert.ok(susp.some((f) => f.tradeDate === "2021-09-22"), `SUSPENDED 落在缺行交易日 09-22（实际 ${JSON.stringify(susp.map((s) => s.tradeDate))}）`);
    const sellLater = res.executedFills.some((f) => f.action === "sell" || f.action === "buy");
    void sellLater; // 本例信号只挂一次买入，停牌日拒后不重试（买入义务不保留）；不要求成交
    // 同 run 同日不得既成交又 SUSPENDED（双留痕禁）
    const byDay = new Map<string, { executed: number; suspended: number }>();
    for (const f of res.fills) {
      const e = byDay.get(f.tradeDate) ?? { executed: 0, suspended: 0 };
      if (f.rejectReason == null && f.shares > 0) e.executed++;
      if (f.rejectReason === "SUSPENDED") e.suspended++;
      byDay.set(f.tradeDate, e);
    }
    for (const [d, e] of byDay) {
      assert.ok(!(e.executed > 0 && e.suspended > 0), `同日 ${d} 不得既成交又 SUSPENDED（双留痕）`);
    }
  } finally {
    db.close();
  }
});

/** B3-R2d：missingTradingDaysBetween 按权威日历判定（跨休市 missed=0） */
test("B3-R2d：missingTradingDaysBetween 传入日历 → 休市日不计（端午 missed=0）；无日历 → 旧工作日近似保持", async () => {
  const { missingTradingDaysBetween } = await import("../src/server/execution/engine.ts");
  // 06-11(五) → 06-15(二)：中间 06-12 周六 06-13 周日 06-14 端午休市
  const klineSet = new Set(["2021-06-11", "2021-06-15"]);
  const authority = new Set(["2021-06-07", "2021-06-08", "2021-06-09", "2021-06-10", "2021-06-11", "2021-06-15", "2021-06-16", "2021-06-17", "2021-06-18"]);
  assert.equal(missingTradingDaysBetween("2021-06-11", "2021-06-15", klineSet, authority), 0, "权威日历下跨端午 missed=0（不假停牌）");
  const oldWay = missingTradingDaysBetween("2021-06-11", "2021-06-15", klineSet);
  assert.equal(oldWay, 1, "无日历旧口径：06-14 工作日缺行 missed=1（兼容历史夹具）");
});
