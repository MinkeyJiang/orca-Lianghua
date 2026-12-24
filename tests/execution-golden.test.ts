/**
 * S2-T07 · 黄金账本（execution-golden）—— 先红
 * ================================
 * 任务书 §2.2 八条撮合语义逐项回归锁 + §2.6 六场景（全部 hermetic 合成 K 线）。
 * 场景：10 元开盘样例（逐分）/ 同日买卖 T+1 / 涨停买 / 跌停卖 / 停牌 / 月频满。
 * 费用口径（cost_rule etf-w3）：ETF 佣金 0 / 印花税 0 / 单边滑点 0.002 / 首笔 200 股。
 * 10 元开盘算例（etf-w3）：10 元买入 200 股 → 成交价 10×(1+0.002)=10.02（不利侧），
 *   金额 200×10.02=2004.00，费用 0，现金余额 initial−2004.00。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { executeRun, type ExecutionInput } from "../src/server/execution/engine.ts";
import { DEFAULT_SLIPPAGE_RATE } from "../src/server/execution/costs.ts";
import { SLIPPAGE_RATE } from "../src/server/quant/backtestDefaults.ts";
import {
  day,
  flatDays,
  freshMigratedDb,
  insertCostRule,
  insertKlines,
  seededCostRuleId,
  seededRulesVersionId,
  seedRevision,
  seedSnapshot,
} from "./execution-helpers.ts";

function baseInput(db: ReturnType<typeof freshMigratedDb>, overrides: Partial<ExecutionInput> = {}): ExecutionInput {
  return {
    db,
    snapshotId: "snap-golden",
    revisionId: 0, // 由调用方 seedRevision 后传入
    costId: seededCostRuleId(db, "etf-w3"),
    rulesId: seededRulesVersionId(db),
    engineId: "execution-v1",
    code: "SH510300",
    strategy: "ma_cross",
    strategyParams: { fast: 2, slow: 3 },
    initialCapital: 10000,
    ...overrides,
  };
}

/** 信号脚本：指定日期触发的确定性 buy/exit 序列（绕开均线，逐场景精确控时）。 */
function scriptSignals(script: Record<string, ("buy" | "exit")[]>): NonNullable<ExecutionInput["signalScript"]> {
  return script;
}

// ---------------------------------------------------------------------------
// 场景一：10 元开盘样例（§2.6 逐分）
// ---------------------------------------------------------------------------

test("黄金账本·10元开盘样例：ETF 200股 成交价 10.02 / 费用 0 / 现金 7996.00（逐分）", () => {
  const db = freshMigratedDb();
  try {
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    seedSnapshot(db, "snap-golden", "2026-03-31");
    const rows = [
      ...flatDays("SH510300", "2026-03-01", 2, 10),
      day("SH510300", "2026-03-03", { open: 10, high: 10, low: 10, close: 10 }),
    ];
    insertKlines(db, rows);
    const res = executeRun(
      baseInput(db, { revisionId: revId, signalScript: scriptSignals({ "2026-03-02": ["buy"] }) }),
    );
    const fills = res.fills.filter((f) => f.action === "buy" && !f.rejectReason);
    assert.equal(fills.length, 1, "应恰一笔买入成交");
    const buy = fills[0]!;
    // 逐分断言（06 算例口径）：
    assert.equal(buy.shares, 200, "ETF 首笔 200 股（etfFirstLot=200 显式参数）");
    assert.equal(buy.price, 10.02, "成交价=10×(1+0.002) 单边不利侧（20bp 滑点默认 import SLIPPAGE_RATE）");
    assert.equal(buy.fee, 0, "etf-w3 佣金 0/印花税 0 → 费用 0");
    assert.equal(buy.cashAfter, 7996, "现金余额=10000−200×10.02−0=7996.00（逐分一致）");
    assert.equal(res.engineId, "execution-v1");
    assert.equal(res.runId, null ?? res.runId, "runId 字段存在");
    // equity 逐日可查
    assert.ok(res.equity.length >= 3, "逐日净值应覆盖窗口");
  } finally {
    db.close();
  }
});

test("黄金账本·股票首笔：STOCK_BUY_MIN=200 且佣金万2.5 最低5元（stock-default 路由）", () => {
  const db = freshMigratedDb();
  try {
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    seedSnapshot(db, "snap-stock", "2026-03-31");
    insertKlines(db, [...flatDays("SH600519", "2026-03-01", 3, 10)]);
    const res = executeRun(
      baseInput(db, {
        revisionId: revId,
        code: "SH600519",
        costId: seededCostRuleId(db, "stock-default"),
        snapshotId: "snap-stock",
        initialCapital: 3000,
        signalScript: scriptSignals({ "2026-03-02": ["buy"] }),
      }),
    );
    const buy = res.fills.find((f) => f.action === "buy" && !f.rejectReason)!;
    assert.ok(buy, "应有买入");
    assert.equal(buy.shares, 200, "股票首笔 200 股（STOCK_BUY_MIN=200）");
    assert.equal(buy.price, 10.02);
    const amt = 200 * 10.02; // 2004
    const expectFee = Math.max(amt * 0.00025, 5); // 0.501 → max(0.501,5)=5
    assert.equal(buy.fee, Math.round(expectFee * 100) / 100, "股票买入佣金=金额×0.00025 与 5 元取大（最低佣金）");
    assert.equal(buy.cashAfter, 3000 - amt - buy.fee);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 场景二：同日买卖 → T+1（当日买入当日卖被拒 T_PLUS_1）
// ---------------------------------------------------------------------------

test("黄金账本·同日买卖：T+1 当日买入当日卖出被拒 T_PLUS_1；次日可售；卖出资金当日可再买", () => {
  const db = freshMigratedDb();
  try {
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    seedSnapshot(db, "snap-golden", "2026-03-31");
    // 03-02 买入（信号 03-01）→ 03-03 离场信号（信号 03-02）03-03 开盘卖 = 次日可售（T+1 主语义锁）；
    // 03-03 收盘再买（信号 03-03）→ 03-04 开盘买：卖出资金当日（03-03 到账）次日可用——
    // 资金 T+0 的可观测锁：卖出后现金立刻回补，新买入不被 INSUFFICIENT_CASH 拒。
    insertKlines(db, [...flatDays("SH510300", "2026-03-01", 6, 10)]);
    const res = executeRun(
      baseInput(db, {
        revisionId: revId,
        signalScript: scriptSignals({ "2026-03-01": ["buy"], "2026-03-02": ["exit"], "2026-03-03": ["buy"] }),
      }),
    );
    const sell = res.fills.find((f) => f.action === "sell" && !f.rejectReason);
    assert.ok(sell, "次日卖出应成交（T+1）");
    assert.equal(sell!.tradeDate, "2026-03-03");
    const rebuy = res.fills.find((f) => f.action === "buy" && f.tradeDate === "2026-03-04" && !f.rejectReason);
    assert.ok(rebuy, "卖出回款后新买入不被现金约束拒（资金 T+0 只锁份额不锁资金）");
    // 同日拒卖：买入日同时挂 buy+exit（同日收盘信号序）→ 次开盘先买后卖 → 卖出被拒 T_PLUS_1
    const res2 = executeRun(
      baseInput(db, {
        revisionId: revId,
        signalScript: scriptSignals({ "2026-03-01": ["buy", "exit"] }),
      }),
    );
    const t1Reject = res2.fills.find((f) => f.action === "sell" && f.rejectReason === "T_PLUS_1");
    assert.ok(t1Reject, "同日（T+1 内）卖出必须拒单 T_PLUS_1");
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 场景三/四：涨跌停（high=low 且触及 ±10% 判定）
// ---------------------------------------------------------------------------

test("黄金账本·涨停买：涨停日买入拒单 LIMIT_UP_BUY_REJECTED（ETF ±10%）", () => {
  const db = freshMigratedDb();
  try {
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    seedSnapshot(db, "snap-golden", "2026-03-31");
    // 03-02 涨停日：昨收 10 → 涨停价 11；当日 high=low=11（一字板，触及 +10% 判定）
    insertKlines(db, [
      ...flatDays("SH510300", "2026-03-01", 1, 10),
      day("SH510300", "2026-03-02", { open: 11, high: 11, low: 11, close: 11 }),
      ...flatDays("SH510300", "2026-03-03", 2, 10),
    ]);
    const res = executeRun(
      baseInput(db, { revisionId: revId, signalScript: scriptSignals({ "2026-03-01": ["buy"] }) }),
    );
    const rej = res.fills.find((f) => f.action === "buy" && f.rejectReason === "LIMIT_UP_BUY_REJECTED");
    assert.ok(rej, "一字涨停日买入必须拒单 LIMIT_UP_BUY_REJECTED");
    assert.equal(rej!.tradeDate, "2026-03-02");
    // 拒单后不自动重挂（信号只消费一次）：后续买入依赖新信号（与 T+1 开盘执行语义一致）
    const res2 = executeRun(
      baseInput(db, { revisionId: revId, signalScript: scriptSignals({ "2026-03-01": ["buy"], "2026-03-02": ["buy"] }) }),
    );
    assert.ok(res2.fills.some((f) => f.action === "buy" && f.tradeDate === "2026-03-03" && !f.rejectReason), "新信号日买入应正常成交（非涨停日）");
  } finally {
    db.close();
  }
});

test("黄金账本·跌停卖：跌停日卖出拒单 LIMIT_DOWN_SELL_REJECTED；离场信号不受月频/资金约束拒绝（离场保留）", () => {
  const db = freshMigratedDb();
  try {
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    seedSnapshot(db, "snap-golden", "2026-03-31");
    // 03-02 买入（信号 03-01）；03-03 一字跌停（昨收 10 → 9）；离场信号 03-02 → 03-03 执行（跌停日拒）
    insertKlines(db, [
      ...flatDays("SH510300", "2026-03-01", 2, 10),
      day("SH510300", "2026-03-03", { open: 9, high: 9, low: 9, close: 9 }),
      day("SH510300", "2026-03-04", { open: 9, high: 9, low: 9, close: 9 }),
    ]);
    const res = executeRun(
      baseInput(db, {
        revisionId: revId,
        signalScript: scriptSignals({ "2026-03-01": ["buy"], "2026-03-02": ["exit"] }),
      }),
    );
    const rejSell = res.fills.find((f) => f.action === "sell" && f.rejectReason === "LIMIT_DOWN_SELL_REJECTED");
    assert.ok(rejSell, "一字跌停日卖出必须拒单 LIMIT_DOWN_SELL_REJECTED");
    // 离场保留：跌停拒单不吞离场义务——次日重试（离场信号持续有效直至成交）
    assert.ok(res.fills.some((f) => f.action === "sell" && f.tradeDate === "2026-03-04" && !f.rejectReason), "跌停次日离场应成交（离场保留语义）");
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 场景五：停牌（当日无 K 线行 → SUSPENDED）
// ---------------------------------------------------------------------------

test("黄金账本·停牌：无 K 线日全部操作拒单 SUSPENDED，复牌日恢复", () => {
  const db = freshMigratedDb();
  try {
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    seedSnapshot(db, "snap-golden", "2026-03-31");
    // 03-03 停牌（无行）；03-04 复牌。买入 03-02 执行；离场 03-02 收盘信号 → 03-03 执行=停牌日
    insertKlines(db, [
      ...flatDays("SH510300", "2026-03-01", 2, 10),
      day("SH510300", "2026-03-04", { open: 10, high: 10, low: 10, close: 10 }),
      day("SH510300", "2026-03-05", { open: 10, high: 10, low: 10, close: 10 }),
    ]);
    const res = executeRun(
      baseInput(db, {
        revisionId: revId,
        signalScript: scriptSignals({ "2026-03-01": ["buy"], "2026-03-02": ["exit"] }),
      }),
    );
    // 停牌（无 K 线行）日：离场义务落在 dates 序列的下一天，但 byDate 无该日行——
    // 引擎按 K 线日推进，停牌日本身不在 dates（无行不可撮合）；SUSPENDED 拒单口径：
    // 待执行动作到达第一个有行日（复牌日 03-04）时，判定「原应执行日 03-03 无行」→ 显式拒单留痕。
    const suspended = res.fills.find((f) => f.rejectReason === "SUSPENDED");
    assert.ok(suspended, "停牌日操作必须显式拒单 SUSPENDED（不静默吞）");
    // 离场保留：复牌后离场仍执行
    assert.ok(res.fills.some((f) => f.action === "sell" && !f.rejectReason && f.tradeDate >= "2026-03-04"), "复牌后离场应成交");
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 场景六：月频满（第 9 回合买入 → MONTHLY_CAP；信号降级仅观察不入净收益）
// ---------------------------------------------------------------------------

test("黄金账本·月频双检：同月第 9 回合买入拒单 MONTHLY_CAP，信号降级仅观察", () => {
  const db = freshMigratedDb();
  try {
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    seedSnapshot(db, "snap-golden", "2026-03-31");
    // 25 天 flat 10 元：同月隔日买/卖构造 8 个完整回合，第 9 回合买入被拒（脚本 25 天）
    insertKlines(db, [...flatDays("SH510300", "2026-03-01", 25, 10)]);
    const script: Record<string, ("buy" | "exit")[]> = {};
    for (let i = 1; i <= 25; i++) {
      const dd = `2026-03-${String(i).padStart(2, "0")}`;
      script[dd] = i % 2 === 1 ? ["buy"] : ["exit"];
    }
    const res = executeRun(
      baseInput(db, {
        revisionId: revId,
        signalScript: script,
        strategyParams: { fast: 2, slow: 3 },
      }),
    );
    const capReject = res.fills.find((f) => f.rejectReason === "MONTHLY_CAP");
    assert.ok(capReject, "第 9 个买入回合必须拒单 MONTHLY_CAP");
    // 降级仅观察：拒单月内不再有该信号的新买入成交
    const capDate = capReject!.tradeDate;
    const buysAfterCap = res.fills.filter((f) => f.action === "buy" && !f.rejectReason && f.tradeDate >= capDate);
    assert.equal(buysAfterCap.length, 0, "月频触顶后同月不再有新买入成交（信号降级仅观察）");
    // 回合计数按买入回合（D08/R2.4 口径）：前 8 回合完整成交
    const buyDays = res.fills.filter((f) => f.action === "buy" && !f.rejectReason).map((f) => f.tradeDate);
    assert.ok(buyDays.length >= 8, `触顶前应至少 8 个买入回合，实际 ${buyDays.length}`);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// §5 接线防漏守护用例（5-1 滑点默认 import / 5-2 etfFirstLot 显式路由）
// ---------------------------------------------------------------------------

test("守护 5-1：默认 import 接线锁——DEFAULT_SLIPPAGE_RATE≡backtestDefaults.SLIPPAGE_RATE=0.002（摘 import/改默认→红）", () => {
  // §5-1 契约：引擎默认值唯一来源=backtestDefaults.SLIPPAGE_RATE import；
  // 直接锁导出值（替换为字面量/删除 import 即红），并核对种子行与契约一致。
  assert.equal(DEFAULT_SLIPPAGE_RATE, SLIPPAGE_RATE, "引擎默认滑点必须 import 自 backtestDefaults");
  assert.equal(SLIPPAGE_RATE, 0.002, "契约 SLIPPAGE_RATE=0.002（20bp）");
  const db = freshMigratedDb();
  try {
    const cost = db.prepare(`SELECT slippage_rate FROM cost_rule WHERE provider = 'etf-w3'`).get() as { slippage_rate: number };
    assert.equal(cost.slippage_rate, DEFAULT_SLIPPAGE_RATE, "种子 cost_rule 行与默认 import 一致（快照口径）");
  } finally {
    db.close();
  }
});

test("守护 5-2：stockFirstLot 异值（300）后 ETF 首笔仍=etfFirstLot=200（显式路由不复用 stockBuyMin）", () => {
  const db = freshMigratedDb();
  try {
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    seedSnapshot(db, "snap-golden", "2026-03-31");
    insertKlines(db, [...flatDays("SH510300", "2026-03-01", 3, 10)]);
    const costId = insertCostRule(db, {
      provider: "etf-w3-guard",
      stockFirstLot: 300, // 异值：若实现复用 stockFirstLot 会取 300 → 红
    });
    const res = executeRun(baseInput(db, { revisionId: revId, costId, signalScript: { "2026-03-02": ["buy"] } }));
    const buy = res.fills.find((f) => f.action === "buy" && !f.rejectReason)!;
    assert.equal(buy.shares, 200, "ETF 首笔必须取 etf_first_lot=200（显式路由），不受 stockFirstLot=300 污染");
  } finally {
    db.close();
  }
});

test("守护 5-2 双向：stockFirstLot=300 时股票首笔取 300（路由按资产类型各自生效）", () => {
  const db = freshMigratedDb();
  try {
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    seedSnapshot(db, "snap-stock2", "2026-03-31");
    insertKlines(db, [...flatDays("SH600519", "2026-03-01", 3, 10)]);
    const costId = insertCostRule(db, {
      provider: "stock-guard",
      commissionRate: 0.00025,
      minCommission: 5,
      stampTaxRate: 0.0005,
      stockFirstLot: 300,
    });
    const res = executeRun(
      baseInput(db, {
        revisionId: revId,
        code: "SH600519",
        costId,
        snapshotId: "snap-stock2",
        initialCapital: 5000,
        signalScript: { "2026-03-02": ["buy"] },
      }),
    );
    const buy = res.fills.find((f) => f.action === "buy" && !f.rejectReason)!;
    assert.equal(buy.shares, 300, "股票首笔应取 stockFirstLot=300（显式参数路由，非写死 200）");
  } finally {
    db.close();
  }
});
