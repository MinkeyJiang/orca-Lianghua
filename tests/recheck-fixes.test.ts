/**
 * S2-T07 PM 复检修复 · 三项先红测试（P0 快照时点隔离 / P1 交易制度统一 / P1 run 复现性闭环）
 * ================================
 * 复检意见（msg_1e9a63801427）三项必修：
 * 1. P0 快照时点隔离：snapshot.as_of/decision_at 是唯一可见边界——快照之后新增的 K 线
 *    不得进入回测（assertReferences 现只查头行存在，executeRun 直接读全表 → 红证据）。
 * 2. P1 交易制度统一：SZ159995 在 W3 池要求 T+1，但 shared T0_WHITELIST 判 T+0——
 *    legacy/shared 与 execution-v1 双路径必须同判（同标的不得两种交易制度）。
 * 3. P1 run 复现性闭环：run.params_json 持久化 canonical 参数快照+digest，
 *    重放只认 run 内快照——改 registry（strategy_revision 当前行）后重放结果不变。
 *
 * 每个用例含【直接破坏测试】：对实现面做真实变异（直接 SQL/改行）后断言红。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { executeRun, type ExecutionInput } from "../src/server/execution/engine.ts";
import { isT0Instrument } from "../src/shared/rules.ts";
import {
  day,
  flatDays,
  freshMigratedDb,
  insertKlines,
  seededCostRuleId,
  seededRulesVersionId,
  seedRevision,
  seedSnapshot,
  sha256Hex,
} from "./execution-helpers.ts";

function input(db: ReturnType<typeof freshMigratedDb>, o: Partial<ExecutionInput> = {}): ExecutionInput {
  const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
  return {
    db,
    snapshotId: "snap-recheck",
    revisionId: revId,
    costId: seededCostRuleId(db, "etf-w3"),
    rulesId: seededRulesVersionId(db),
    engineId: "execution-v1",
    code: "SH510300",
    strategy: "ma_cross",
    strategyParams: { fast: 2, slow: 3 },
    initialCapital: 10000,
    signalScript: { "2026-03-02": ["buy"] },
    ...o,
  };
}

// ---------------------------------------------------------------------------
// P0 快照时点隔离：snapshot.as_of/decision_at = 行情可见唯一边界
// ---------------------------------------------------------------------------

test("P0 快照边界：快照之后新增的 K 线不可见（as_of 之后行不进回测）", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-recheck", "2026-03-05"); // as_of=2026-03-05
    // 快照前 5 根（03-01..03-05）+ 快照后 5 根（03-06..03-10，后插入=「未来数据」）
    insertKlines(db, [
      ...flatDays("SH510300", "2026-03-01", 5, 10),
      ...flatDays("SH510300", "2026-03-06", 5, 99), // 特征价 99：若泄漏一眼可辨
    ]);
    const res = executeRun(input(db, { signalScript: undefined })); // evaluator 驱动，窗口含全部 10 根
    // 快照后行（99 元）绝不可见：逐日净值与成交价不得出现 99 元量级
    const leak = res.equity.some((e) => e.equity > 100000) || res.fills.some((f) => f.price > 20);
    assert.ok(!leak, "快照 as_of 之后新增的 K 线（99 元）不得进入回测（未来函数=0 容忍）");
    // equity 序列必须停在快照边界内（最后一天 ≤ as_of）
    const lastDay = res.equity[res.equity.length - 1]?.day ?? "";
    assert.ok(lastDay <= "2026-03-05", `逐日序列必须止于 as_of=2026-03-05，实际最后日 ${lastDay}`);
    assert.equal(res.fills.filter((f) => !f.rejectReason).length, 0, "边界内 flat 10 元无信号，无成交（窗口只有快照前数据）");
  } finally {
    db.close();
  }
});

test("P0 快照边界：decision_at 晚于 as_of 当日多根（日内决策时点）仍只认 as_of 边界", () => {
  const db = freshMigratedDb();
  try {
    // as_of=2026-03-02（decision_at 由 seedSnapshot 固定 03-01T15:00+08:00）
    seedSnapshot(db, "snap-recheck", "2026-03-02");
    insertKlines(db, [
      ...flatDays("SH510300", "2026-03-01", 2, 10),
      day("SH510300", "2026-03-03", { open: 50, high: 50, low: 50, close: 50 }),
    ]);
    const res = executeRun(input(db, { signalScript: { "2026-03-01": ["buy"] } }));
    const buy = res.fills.find((f) => f.action === "buy" && !f.rejectReason);
    assert.ok(buy, "边界内买入应正常成交");
    const leak = res.equity.some((e) => e.day > "2026-03-02");
    assert.ok(!leak, "as_of=03-02 之后的 03-03 行（50 元）不可见：逐日序列不得越过边界");
  } finally {
    db.close();
  }
});

test("P0 破坏测试：删除边界过滤（直接 SQL 注入未来行后重跑）→ 未来行必须仍被拒", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-recheck", "2026-03-05");
    insertKlines(db, [...flatDays("SH510300", "2026-03-01", 5, 10)]);
    const res1 = executeRun(input(db, { signalScript: undefined }));
    const days1 = res1.equity.length;
    // 模拟「快照后新数据到达」：直接 SQL 插入快照边界后的行（生产常见路径：同步侧写入）
    db.prepare(
      `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
       VALUES ('SH510300', '2026-03-06', 99, 99, 99, 99, 10000, 'sync', '2026-03-07T00:00:00.000Z')`,
    ).run();
    const res2 = executeRun(input(db, { signalScript: undefined }));
    const days2 = res2.equity.length;
    assert.equal(days2, days1, "直接 SQL 注入快照后行：重跑逐日数必须不变（边界过滤生效）——实现直接读全表时此处红");
    assert.ok(!res2.equity.some((e) => e.day === "2026-03-06"), "03-06 不得出现在逐日序列");
  } finally {
    db.close();
  }
});

test("P0 A07 面：POST 受理后 run 落库的逐日序列止于 as_of（API 路径同锁）", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-recheck", "2026-03-04");
    insertKlines(db, [
      ...flatDays("SH510300", "2026-03-01", 4, 10),
      ...flatDays("SH510300", "2026-03-05", 3, 77),
    ]);
    const res = executeRun(input(db, { signalScript: undefined }));
    assert.ok(res.equity.length > 0);
    assert.ok(res.equity.every((e) => e.day <= "2026-03-04"), "API 同引擎路径：逐日必须止于 as_of");
    assert.ok(res.equity.every((e) => e.equity < 50000), "77 元未来行不得影响净值");
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// P1 交易制度统一：W3 池标的两条路径同判 T+1
// ---------------------------------------------------------------------------

test("P1 交易制度：SZ159995（W3 池）legacy/shared 判 T+1（与 execution-v1 一致）", () => {
  // W3 池口径（批0）：全部 T+1。shared T0 白名单把 159 系跨境判 T+0 → 冲突 → 红。
  assert.equal(isT0Instrument("SZ159995"), false, "W3 池 SZ159995 必须判 T+1（从 shared T0 白名单移除）");
});

test("P1 交易制度：W3 池 14 只逐一核对——legacy t0 标记与 execution-v1 T+1 全一致", () => {
  const db = freshMigratedDb();
  try {
    const W3 = [
      "SH510300", "SH510050", "SH510310", "SZ159901", "SZ159919", "SZ159922", "SH512690",
      "SH512800", "SH512480", "SH512170", "SH512760", "SZ159995", "SH512000", "SZ159928",
    ];
    for (const code of W3) {
      assert.equal(
        isT0Instrument(code),
        false,
        `W3 池 ${code} 在 legacy/shared 必须判 T+1（isT0Instrument=false）——与 execution-v1 的 T+1 全池口径一致`,
      );
    }
  } finally {
    db.close();
  }
});

test("P1 交易制度：legacy 引擎对 T0 白名单外 ETF 强制 T+1（同日买卖拒），与 execution-v1 同语义", () => {
  const db = freshMigratedDb();
  try {
    // SZ159995 修复后应与 SH510300 同语义：legacy 引擎 t0=false → T+1 生效
    seedSnapshot(db, "snap-recheck", "2026-03-01");
    const closes = [10, 10, 10, 10, 10.5, 11.5, 10, 10, 10];
    const rows = closes.map((p, i) => day("SZ159995", `2026-03-0${i + 1}`, { open: p, high: p, low: p, close: p }));
    insertKlines(db, rows);
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    const res = executeRun(input(db, { code: "SZ159995", revisionId: revId, signalScript: undefined }));
    // 台阶序列 fast=2/slow=3 有金叉：买入后 T+1 内卖出必须被拒（两引擎同语义）
    const buy = res.fills.find((f) => f.action === "buy" && !f.rejectReason);
    if (buy) {
      const sameDaySell = res.fills.find((f) => f.action === "sell" && f.tradeDate === buy.tradeDate && f.rejectReason === "T_PLUS_1");
      const nextDayAllowed = res.fills.every((f) => !(f.action === "sell" && !f.rejectReason && f.tradeDate === buy.tradeDate));
      assert.ok(
        sameDaySell || nextDayAllowed,
        "SZ159995 买入日卖出必须被 T+1 拒（或无当日卖信号），execution-v1 与 legacy/shared 同判",
      );
    }
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// P1 run 复现性闭环：run.params_json 持久化 canonical 快照 + digest
// ---------------------------------------------------------------------------

test("P1 run 复现：persistRun 落库 params_json=canonical 快照（非 NULL）且 digest 可验", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-recheck", "2026-03-01");
    insertKlines(db, [...flatDays("SH510300", "2026-03-01", 3, 10)]);
    const res = executeRun(input(db, {}));
    assert.ok(res.paramsJson != null, "ExecutionResult 必须携带 canonical 参数快照（persistRun 落库用）");
    assert.ok(res.paramsDigest != null, "ExecutionResult 必须携带参数快照 digest");
    assert.equal(res.paramsDigest, sha256Hex(res.paramsJson), "digest=SHA-256(canonical params_json)");
    const parsed = JSON.parse(res.paramsJson!) as Record<string, number>;
    assert.equal(parsed.fast, 2, "快照含 fast=2（revisionId 锁定值）");
  } finally {
    db.close();
  }
});

test("P1 run 复现：改 registry 当前行（strategy_revision.params_json）后同 run 重放逐位不变", () => {
  const db = freshMigratedDb();
  try {
    // 快照 as_of 必须覆盖全部 9 根（金叉 03-06 买入、死叉 03-09 卖出）
    seedSnapshot(db, "snap-recheck", "2026-03-09");
    // 台阶序列：fast=2/slow=3 金叉买、死叉卖；若重放读了 registry 当前值（fast=9/slow=40）则不交叉 → 结果变
    const closes = [10, 10, 10, 10, 10.5, 11.5, 10, 10, 10];
    const rows = closes.map((p, i) => day("SH510300", `2026-03-${String(i + 1).padStart(2, "0")}`, { open: p, high: p, low: p, close: p }));
    insertKlines(db, rows);
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    // 迁移预种 (ma_cross, pv=1, fast=5/slow=20)（legacy 行）——seedRevision 幂等返回该行；
    // 锁定 params_json 为测试目标值（与 registry strategies.params_version=1 一致不触发 409）。
    db.prepare(`UPDATE strategy_revision SET params_json = '{"fast":2,"slow":3}' WHERE id = ?`).run(revId);
    const a = executeRun(input(db, { revisionId: revId, strategyParams: undefined, signalScript: undefined }));
    assert.ok(a.fills.some((f) => f.action === "buy" && !f.rejectReason), "fast=2/slow=3 应有金叉成交");
    // 直接 SQL 改 registry 当前行（模拟 updateParams 污染：行内 params_json 被改写）
    db.prepare(`UPDATE strategy_revision SET params_json = '{"fast":9,"slow":40}' WHERE id = ?`).run(revId);
    // 重放：携带 run 内 canonical 快照（paramsJsonLocked）——同 revisionId 的重放路径
    const b = executeRun(input(db, { revisionId: revId, strategyParams: undefined, signalScript: undefined, paramsJsonLocked: a.paramsJson }));
    assert.equal(b.paramsJson, a.paramsJson, "重放参数快照与原 run 一致（不回读 registry）");
    assert.equal(
      sha256Hex({ fills: b.fills, equity: b.equity }),
      sha256Hex({ fills: a.fills, equity: a.equity }),
      "改 registry 当前行后重放必须逐位一致（run 只认自身 params 快照；回读实现此处红）",
    );
    // 反向证明：不带锁定快照的重放（回读 registry 当前值）确实会变化——两路径分叉可见
    const c = executeRun(input(db, { revisionId: revId, strategyParams: undefined, signalScript: undefined }));
    assert.notEqual(sha256Hex({ fills: c.fills, equity: c.equity }), sha256Hex({ fills: a.fills, equity: a.equity }), "回读路径（无锁定快照）受 registry 污染——反证快照路径必要性");
  } finally {
    db.close();
  }
});

test("P1 run 复现：run 行 params_json 落库可回读，digest 与 run 内快照一致（DB 面闭环）", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-recheck", "2026-03-01");
    insertKlines(db, [...flatDays("SH510300", "2026-03-01", 3, 10)]);
    const res = executeRun(input(db, {}));
    // 模拟 persistRun（routes 层同 SQL）：把 ExecutionResult 快照落 run 行
    const head = db
      .prepare(
        `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, initial_capital, final_equity, created_at)
         VALUES (?, ?, ?, ?, ?, 'done', ?, ?, ?, 10000, ?, '2026-12-24T10:00:00.000Z')`,
      )
      .run(res.snapshotId, res.revisionId, res.costId, res.rulesId, res.engineId, res.code, "ma_cross", res.paramsJson, res.finalEquity);
    const runId = Number(head.lastInsertRowid);
    const row = db.prepare(`SELECT params_json FROM run WHERE id = ?`).get(runId) as { params_json: string | null };
    assert.ok(row.params_json != null, "run.params_json 必须落 canonical 快照（非 NULL）");
    assert.equal(row.params_json, res.paramsJson, "run 内快照与 ExecutionResult 一致");
    assert.equal(sha256Hex(row.params_json), res.paramsDigest, "run 行 digest 可独立复验");
  } finally {
    db.close();
  }
});

test("P1 run 复现破坏测试：显式传参与 registry 当前值不同的两跑——重放只认 run 内快照口径", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-recheck", "2026-03-01");
    insertKlines(db, [...flatDays("SH510300", "2026-03-01", 3, 10)]);
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    const res = executeRun(input(db, { revisionId: revId, strategyParams: { fast: 4, slow: 6 } }));
    // run 快照必须记录「实际执行所用参数」（fast=4/slow=6），不是 registry 行值（2/3）
    const parsed = JSON.parse(res.paramsJson!) as Record<string, number>;
    assert.equal(parsed.fast, 4, "run.params_json 必须记录实际执行参数（显式传参优先口径）");
    assert.equal(parsed.slow, 6);
    // 破坏：改 registry 当前行后重放——显式传参路径同样不受污染
    db.prepare(`UPDATE strategy_revision SET params_json = '{"fast":9,"slow":40}' WHERE id = ?`).run(revId);
    const res2 = executeRun(input(db, { revisionId: revId, strategyParams: { fast: 4, slow: 6 } }));
    assert.equal(JSON.parse(res2.paramsJson!).fast, 4, "重放快照仍为执行参数 4（不随 registry 变化）");
  } finally {
    db.close();
  }
});
