/**
 * F2 窄修（PM handoff msg_e4d34d6fd74a + 增量基准 msg_c05ed89ea87a）：execution-v1 停牌日净值标记回归锁
 * ================================
 * 缺陷（首席官 W3 判定 item 63）：主循环无当日 K 线时用 equity[last].equity 作为持仓标记价，
 * 带仓跨缺行日后当日 equity = cash + shares × 前日总权益 → 虚增（次日自愈恢复）；空仓不受影响。
 * 修复语义（F2-2）：停牌/缺行日持仓按「该标的缺行日之前最近一根 K 线的 close」标记
 * （preloaded qfq 口径与逐日 equity 同尺度）；现金/股数/成交/信号/finalEquity 不被修复改写；
 * 无任何已知价（缺行日早于该标的首根 K 线）→ fail-closed（NO_MARK_PRICE，禁静默编造）。
 *
 * 场景记号：D=有行日、H=缺行日（交易日历在案、无 K 线行）。窗口 D1..D4/H/D6，各 D 收盘价 10 元。
 * 买入信号 D3 收盘 → D4 开盘成交 200 股 @10.02（etf-w3 佣金 0、滑点 0.002）→ cash=7996，
 * 持仓 200 股跨 H：修复后 H 当日 equity = 7996 + 200×10 = 9996；
 * 修复前实际 = 7996 + 200×9996(D4 前日总权益) = 2,007,196（虚增——先红点）。
 *
 * 覆盖（F2-1/F2-3 + 增量基准三）：
 * - F2-R1 先红：带仓跨缺行日命中「前日总权益被当单价」路径（修复前具体断言红，非 import/编译失败）；
 * - F2-R2 五个真实缺行日逐一合成复现（带仓跨洞，最后已知 close 标记 + 次日自愈行不掩盖）；
 * - F2-R3 pendingExit 跨缺行日：SUSPENDED 留痕语义与条数不变（B3 教训：留痕只由主循环一处负责）；
 * - F2-R4 多缺行日：标记价=缺行日之前最近一根 K 线的 close（中间有行日刷新基准）；
 * - F2-R5 maxDD 回归锁：修复后 equity 序列无 >50% 异常跳升/人造回撤；
 * - F2-R6 修复不改现金/成交/finalEquity（口径分离守护；同输入 digest 确定性）；
 * - F2-R7 qfq 口径分离：raw≠qfq 时缺行日标记价=qfq close（非 raw close）；
 * - F2-R8 静态契约：engine 无「前日总权益当标记价」路径 + NO_MARK_PRICE fail-closed 守护在位
 *   （F1-R6 同款静态断言风格；缺行日早于首根 K 线经公共输入不可达，属防御性守护）。
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  executeRun,
  canonicalJson,
  round2,
  type ExecutionInput,
  type PreloadedKlineRow,
  type TradingCalendar,
} from "../src/server/execution/engine.ts";
import {
  freshMigratedDb,
  seededCostRuleId,
  seededRulesVersionId,
  seedRevision,
  seedSnapshot,
} from "./execution-helpers.ts";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import type { Database } from "better-sqlite3";

function baseInput(db: Database, o: Partial<ExecutionInput>): ExecutionInput {
  return {
    db,
    snapshotId: "snap-f2-marking",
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

function registerStrategy(db: Database): void {
  db.prepare(
    `INSERT OR IGNORE INTO strategies (name, enabled, params_json, created_at, updated_at, params_version) VALUES ('ma_cross', 1, '{"fast":2,"slow":3}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)`,
  ).run();
}

/** 合成日历（digest 复算口径=canonicalJson({source,windowStart,windowEnd,dates}) SHA-256，与主跑一致） */
function makeCalendar(dates: string[], source = "test-f2-calendar"): TradingCalendar {
  const cal = {
    source,
    windowStart: dates[0]!,
    windowEnd: dates[dates.length - 1]!,
    dates: [...dates].sort(),
  };
  return { ...cal, digest: createHash("sha256").update(canonicalJson(cal)).digest("hex") };
}

/** qfq preloaded 行：raw=close、qfqPrice 独立（默认=close） */
function qfqRow(date: string, close: number, qfqPrice?: number): PreloadedKlineRow {
  return { date, open: close, high: close, low: close, close, qfqPrice: qfqPrice ?? close };
}

/** 全新 hermetic 夹具库（每用例独立） */
function freshFixtureDb(): Database {
  const db = freshMigratedDb();
  registerStrategy(db);
  seedSnapshot(db, "snap-f2-marking", "2026-03-06");
  return db;
}

/**
 * 标准窗口：D1..D4/H/D6（03-02..03-06，H=03-05 缺行日）。
 * buy 信号 D3(03-03) 收盘 → D4(03-04) 开盘成交 200@10.02 → cash=7996，持仓跨 H。
 * 修复后 H equity=9996；修复前=7996+200×9996=2,007,196（红点）。
 */
function holeScenario(): { rows: PreloadedKlineRow[]; cal: TradingCalendar; script: Record<string, ("buy" | "exit")[]> } {
  const tradeDays = ["2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06"];
  const rows = ["2026-03-02", "2026-03-03", "2026-03-04", "2026-03-06"].map((d) => qfqRow(d, 10));
  const cal = makeCalendar(tradeDays);
  const script = { "2026-03-03": ["buy"] };
  return { rows, cal, script };
}

function runHole(db: Database): ReturnType<typeof executeRun> {
  const { rows, cal, script } = holeScenario();
  return executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-06", tradingCalendar: cal, signalScript: script, count: 4 }));
}

test("F2-R1 先红：带仓跨缺行日——缺行日当日 equity 不得用前日总权益当标记价（修复前红）", () => {
  const db = freshFixtureDb();
  try {
    const res = runHole(db);
    // 持仓跨洞前提：03-04 开盘买入成交 200 股 @10.02，cash=7996
    const buy = res.executedFills.find((f) => f.action === "buy");
    assert.ok(buy && buy.tradeDate === "2026-03-04" && buy.shares === 200, "03-04 买入成交 200 股 @10.02");
    assert.equal(buy!.cashAfter, 7996, "买入后现金=7996");
    // D4 收盘 equity=7996+200×10=9996（有行日按 close 标记，修复前后同）
    assert.equal(res.equity.find((e) => e.day === "2026-03-04")!.equity, 9996, "03-04 收盘 equity=9996");
    // 核心断言（修复后绿/修复前红）：H(03-05) equity = cash + 200×最后已知close(10) = 9996
    // 修复前实际 = cash + 200×前日总权益(9996) = 2,007,196（虚增——红点）
    const e05 = res.equity.find((e) => e.day === "2026-03-05");
    assert.ok(e05, "缺行日 03-05 在 equity 轴（主循环日期轴含缺行日）");
    assert.equal(
      e05!.equity,
      9996,
      "缺行日当日 equity=cash+shares×最后已知close=9996；修复前实际=前日总权益口径 2007196（红）",
    );
    // D6 复牌日按 close 标记（自愈行不再掩盖缺行日）
    assert.equal(res.equity.find((e) => e.day === "2026-03-06")!.equity, 9996, "03-06 复牌日 equity=9996");
  } finally {
    db.close();
  }
});

/** 五个真实缺行日（首席官 W3 判定；生产副本五洞，污染 runs 289/290/291/307/308/309） */
const REAL_HOLES: { code: string; hole: string }[] = [
  { code: "SZ159901", hole: "2021-03-10" },
  { code: "SH512690", hole: "2021-05-14" },
  { code: "SH512480", hole: "2021-03-26" },
  { code: "SH512170", hole: "2021-02-24" },
  { code: "SH512760", hole: "2020-09-09" },
];

for (const { code, hole } of REAL_HOLES) {
  test(`F2-R2 ${code}@${hole} 带仓跨真实缺行日——按最后已知 close 标记（五缺行日逐一锁定）`, () => {
    const db = freshFixtureDb();
    try {
      // 合成复现：H 前四日（D-4..D-1）各 10 元 → D-3 收盘 buy → D-2 开盘成交（持仓跨洞）
      //（日期轴自造、日历含 H、K 线缺 H 一行——与生产副本五洞结构同型）
      const dt = new Date(`${hole}T00:00:00Z`).getTime();
      const calDays: string[] = [];
      const rows: PreloadedKlineRow[] = [];
      for (let k = 4; k >= 1; k--) {
        const d = new Date(dt - k * 86400000).toISOString().slice(0, 10);
        calDays.push(d);
        rows.push(qfqRow(d, 10));
      }
      calDays.push(hole); // 交易日历含缺行日（交易日但无 K 线=停牌语义路径）
      const after = new Date(dt + 86400000).toISOString().slice(0, 10);
      calDays.push(after);
      rows.push(qfqRow(after, 10));
      const cal = makeCalendar(calDays, `test-f2-${code}`);
      const script: Record<string, ("buy" | "exit")[]> = { [calDays[1]!]: ["buy"] }; // D-3 收盘信号
      const res = executeRun(baseInput(db, { code, preloadedRows: rows, asOf: after, tradingCalendar: cal, signalScript: script, count: 5 }));
      // 持仓跨洞前提：买入成交落在 D-2（=calDays[2]）
      const buy = res.executedFills.find((f) => f.action === "buy");
      assert.ok(buy && buy.tradeDate === calDays[2] && buy.shares === 200, `${code} 买入成交落在 ${calDays[2]!}（持仓跨洞前提）`);
      // H 当日 equity = cash(7996) + 200×最后已知close(10) = 9996（修复前=7996+200×9996=2,007,196）
      const eHole = res.equity.find((e) => e.day === hole);
      assert.ok(eHole, `${code} 缺行日 ${hole} 在 equity 轴`);
      assert.equal(eHole!.equity, 9996, `${code}@${hole} 当日 equity=cash+200×最后已知close=9996（修复前=前日总权益口径 2007196）`);
      // 次日自愈行按 close 标记（不掩盖缺行日）
      assert.equal(res.equity.find((e) => e.day === after)!.equity, 9996, `${code} 复牌日 equity=9996（自愈）`);
    } finally {
      db.close();
    }
  });
}

test("F2-R3 pendingExit 跨缺行日：SUSPENDED 留痕语义与条数不变（修复不改成交/留痕）", () => {
  const db = freshFixtureDb();
  try {
    const { rows, cal } = holeScenario();
    // buy 信号 D1 收盘 → D2 开盘成交 → exit 信号 D4(末根有行日) 收盘 → H 顺延 → D6 复牌卖出
    const script: Record<string, ("buy" | "exit")[]> = { "2026-03-02": ["buy"], "2026-03-04": ["exit"] };
    const res = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-06", tradingCalendar: cal, signalScript: script, count: 4 }));
    // 买入成交 D2=03-03；卖出成交 D6=03-06（复牌首日开盘）
    assert.ok(res.executedFills.some((f) => f.action === "buy" && f.tradeDate === "2026-03-03"), "买入成交 D2=03-03");
    assert.ok(res.executedFills.some((f) => f.action === "sell" && f.tradeDate === "2026-03-06"), "卖出成交 D6=03-06（复牌首日）");
    // SUSPENDED 留痕恰一条且条数与修复前一致；卖出侧留痕 tradeDate=复牌首日（B3 既有语义：
    // trySell 用 nextDate 留痕 reason「停牌顺延」），修复不改变留痕语义与条数
    const susp = res.fills.filter((f) => f.rejectReason === "SUSPENDED");
    assert.equal(susp.length, 1, "pendingExit 跨 H 恰一条 SUSPENDED（留痕条数不变）");
    assert.equal(susp[0]!.tradeDate, "2026-03-06", "卖出侧 SUSPENDED 留痕按既有语义落在复牌首日（trySell nextDate，B3 既有行为不变）");
    // H 当日带仓标记（修复后）：持仓 200×最后已知close(10) —— 卖出在 D6 开盘成交，H 仍持仓
    const e05 = res.equity.find((e) => e.day === "2026-03-05")!.equity;
    assert.equal(e05, 9996, "H 当日 equity=cash(7996)+200×最后已知close=9996（修复前=2007196）");
  } finally {
    db.close();
  }
});

test("F2-R4 多缺行日：标记价=缺行日之前最近一根 K 线的 close（中间有行日刷新基准）", () => {
  const db = freshFixtureDb();
  try {
    // 窗口：D1(10) H1 D2(12) H2 D6 —— 两个缺行日，中间有行日 03-04 close=12 刷新基准价
    // 成交前置：buy 信号 03-03 收盘 → 03-04 开盘成交 @12.02（当日有行）→ 持仓跨 H2
    const tradeDays = ["2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06"];
    const rows = [qfqRow("2026-03-02", 10), qfqRow("2026-03-04", 12), qfqRow("2026-03-06", 12)];
    const cal = makeCalendar(tradeDays);
    const script: Record<string, ("buy" | "exit")[]> = { "2026-03-03": ["buy"] };
    const res = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-06", tradingCalendar: cal, signalScript: script, count: 3 }));
    // 成交：03-04 买 200 股 @12.02 → cash=7596（floor((10000×0.25)/12.02/100)×100=200=首手下限）
    const buy = res.executedFills.find((f) => f.action === "buy");
    assert.ok(buy && buy.tradeDate === "2026-03-04" && buy.shares === 200 && buy.price === 12.02, "03-04 买入成交 200 股 @12.02（持仓跨洞前提）");
    const cashAfterBuy = buy!.cashAfter; // =7596
    // H1(03-03) 早于成交日：当日无仓 equity=10000（现金不变）——修复只影响持仓跨洞日
    assert.equal(res.equity.find((e) => e.day === "2026-03-03")!.equity, 10000, "H1(03-03) 尚未持仓：equity=cash=10000");
    // H2(03-05)：最后已知 close 已被 03-04(12) 刷新 → equity=7596+200×12=9996（若沿用 03-02 价则 9596——红）
    assert.equal(res.equity.find((e) => e.day === "2026-03-05")!.equity, 9996, "H2 标记价=03-04 close(12)：7596+2400=9996（若沿用 03-02 价则 9596——红）");
    // D6 复牌按当日 close(12) 标记
    assert.equal(res.equity.find((e) => e.day === "2026-03-06")!.equity, 9996, "D6 复牌按 close(12) 标记=9996");
  } finally {
    db.close();
  }
});

test("F2-R5 maxDD 回归锁：带仓跨缺行日 equity 序列无 >50% 异常跳升/人造回撤", () => {
  const db = freshFixtureDb();
  try {
    const res = runHole(db);
    // maxDD（与 W3 判定同源峰谷口径）：修复前 H 虚增峰 2,007,196 → 次日 9996/峰 ≈ -99.5% 人造回撤
    let peak = res.equity[0]!.equity;
    let maxDD = 0;
    for (const e of res.equity) {
      peak = Math.max(peak, e.equity);
      if (peak > 0) maxDD = Math.min(maxDD, (e.equity - peak) / peak);
    }
    assert.ok(maxDD > -0.5, `带仓跨缺行日 maxDD=${(maxDD * 100).toFixed(2)}% 必须 >-50%（修复前虚增峰致 -99% 量级假回撤）`);
    assert.ok(
      res.equity.every((e) => e.equity >= 9900 && e.equity <= 10100),
      "修复后 equity 序列无异常跳升（全程 9900..10100 带内）",
    );
  } finally {
    db.close();
  }
});

test("F2-R6 修复不改现金/成交/finalEquity：fills、cashAfter、finalEquity 口径分离守护", () => {
  const db = freshFixtureDb();
  try {
    const res = runHole(db);
    // 现金路径不受净值标记影响：买入成交价 10.02、cashAfter=7996（修复前后同）
    const buy = res.executedFills.find((f) => f.action === "buy")!;
    assert.equal(buy.price, 10.02, "成交价=10.02（滑点口径）不变");
    assert.equal(buy.cashAfter, 7996, "买入后 cash=7996 不变");
    // finalEquity=末根 equity=复牌日 close 标记=9996（缺行日在序列中段，不影响终值）
    assert.equal(res.finalEquity, 9996, "finalEquity 不受修复影响");
    // 确定性：同输入重跑 digest 逐字一致
    const db2 = freshFixtureDb();
    try {
      const res2 = runHole(db2);
      const payloadOf = (r: ReturnType<typeof executeRun>) => ({ fills: r.fills, equity: r.equity, finalEquity: r.finalEquity });
      assert.equal(
        createHash("sha256").update(canonicalJson(payloadOf(res2))).digest("hex"),
        createHash("sha256").update(canonicalJson(payloadOf(res))).digest("hex"),
        "同输入两跑 digest 逐字一致（确定性）",
      );
    } finally {
      db2.close();
    }
  } finally {
    db.close();
  }
});

test("F2-R7 qfq 口径分离：raw≠qfq 时缺行日标记价=qfq close（非 raw close）", () => {
  const db = freshFixtureDb();
  try {
    // raw close=10、qfqPrice=5（factor 0.5）：引擎整行按 qfq 口径（close=5）；
    // OHLC 同比缩放：open=5.0、close=5 → 03-04 开盘买入 400 股 @5.01 → cash=10000-2004=7996；
    // H(03-05) 持仓标记价=qfq close(5) → equity=7996+400×5=9996（若误用 raw close=10 则 11996——红）
    const { cal, script } = holeScenario();
    const rows = ["2026-03-02", "2026-03-03", "2026-03-04", "2026-03-06"].map((d) => qfqRow(d, 10, 5));
    const res = executeRun(baseInput(db, { preloadedRows: rows, asOf: "2026-03-06", tradingCalendar: cal, signalScript: script, count: 4 }));
    const buy = res.executedFills.find((f) => f.action === "buy");
    assert.ok(buy && buy.shares === 400 && buy.price === 5.01, "qfq 口径买入 400 股 @5.01（OHLC 同比缩放）");
    // H(03-05)：equity = 7996 + 400×5(qfq close) = 9996（若误用 raw close=10 则 11996——红）
    const e05 = res.equity.find((e) => e.day === "2026-03-05")!.equity;
    assert.equal(e05, 9996, "缺行日按 qfq close(5) 标记：7996+2000=9996（误用 raw close=10 则 11996——红）");
  } finally {
    db.close();
  }
});

test("F2-R8 静态契约：engine 无「前日总权益当标记价」路径 + NO_MARK_PRICE fail-closed 守护在位", () => {
  // F1-R6 同款静态断言（缺行日早于首根 K 线经公共输入不可达，fail-closed 属防御性守护——以源码契约锁定）
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const engineSrc = fs.readFileSync(path.join(repoRoot, "src", "server", "execution", "engine.ts"), "utf8");
  assert.ok(
    engineSrc.includes("NO_MARK_PRICE"),
    "engine 必须含 NO_MARK_PRICE fail-closed 守护（无已知价不虚造净值）",
  );
  assert.ok(
    !/const mark = row \? row\.close : \(equity\[equity\.length - 1\]/.test(engineSrc),
    "engine 不得再用 equity[last].equity 作为缺行日标记价（缺陷路径删除；finalEquity 终值合法读取不受限）",
  );
  assert.ok(
    /lastMarkClose/.test(engineSrc),
    "缺行日标记必须走「该标的最后已知 close」（lastMarkClose）路径",
  );
});
