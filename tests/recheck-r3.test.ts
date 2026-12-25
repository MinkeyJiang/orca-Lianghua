/**
 * S2-T07 PM 二轮复检修复（round 3）· 先红测试
 * ================================
 * 复检意见（msg_26809187f338）三项必修——「601 通过」不算数，必须见真实现：
 *
 * 1. P0 快照时点隔离（深化）：executeRun 不得读活表 kline_day——必须消费
 *    snapshot_item → clean_revision.payload_std 冻结载荷（store.ts 点时语义：
 *    ingested_at/published_at ≤ decision_at 且 event_at 市场日 ≤ as_of）；
 *    活表仅作显式降级兜底（degraded 标记，不静默）。
 *    直接破坏用例：①同日更晚入库行（16:05 > decision 15:00）回测不得变；
 *    ②原 kline_day 行被改写（UPDATE 全表 99 元）回测不得变。
 *
 * 2. P1 legacy 路径真验证：round-2 的「legacy」测试名叫 legacy 实则调 executeRun——
 *    本轮必须调用真实 runBacktest（src/server/backtest.ts，签名 (rows, params) → .t0）
 *    验证 SZ159995 t0=false；三路同判锁：shared(isT0Instrument) / legacy(runBacktest.t0)
 *    / execution-v1(T+1 拒单语义)——同标的同交易制度。
 *    （round-2 已把 SZ159995 移出 shared T0 白名单，故本组验证测试到位即绿；
 *    其先红证据由破坏变异日志 t07r3-break-p1-t0-whitelist.log 提供：白名单加回 → 全组红。）
 *
 * 3. P1 run 复现性闭环（深化）：①run 表增 params_digest 列（v16 定义一次到位——round-4 修正：
 *    T07 占用 v17 违反任务书冻结契约，v17 留给 T08）；
 *    ②DB 重放 POST /api/v2/backtests/:id/replay：读 run 行 params_json 重放，
 *    重放语义=历史复现——不回读 registry 当前值、不触发 VERSION_CHANGED 409；
 *    ③改 registry（行内 params_json + strategies.params_version）后重放逐位一致；
 *    ④GET run 返回参数快照 + digest。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import { executeRun, canonicalJson, type ExecutionInput } from "../src/server/execution/engine.ts";
import { runBacktest } from "../src/server/backtest.ts";
import { freezeSnapshot } from "../src/server/snapshot/store.ts";
import { isT0Instrument } from "../src/shared/rules.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";
import {
  FIXED_NOW,
  day,
  flatDays,
  freshMigratedDb,
  insertKlines,
  makeTempDb,
  openDbFile,
  removeTempDb,
  seededCostRuleId,
  seededRulesVersionId,
  seedRevision,
  seedSnapshot,
  sha256Hex,
} from "./execution-helpers.ts";

// ---------------------------------------------------------------------------
// 夹具：金叉序列（round-2 验证过的 9 日台阶序列：03-05 金叉买、03-08 死叉 → 03-09 卖）
// ---------------------------------------------------------------------------

const CROSS_CLOSES = [10, 10, 10, 10, 10.5, 11.5, 10, 10, 10];

function crossDays(code: string): ReturnType<typeof day>[] {
  return CROSS_CLOSES.map((p, i) =>
    day(code, `2026-03-${String(i + 1).padStart(2, "0")}`, { open: p, high: p, low: p, close: p }),
  );
}

/** W3 池 14 只（批0 字面量口径——不取自被测集合，防循环论证） */
const W3_POOL = [
  "SH510300", "SH510050", "SH510310", "SZ159901", "SZ159919", "SZ159922", "SH512690",
  "SH512800", "SH512480", "SH512170", "SH512760", "SZ159995", "SH512000", "SZ159928",
] as const;

function engineInput(db: ReturnType<typeof freshMigratedDb>, o: Partial<ExecutionInput> = {}): ExecutionInput {
  const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
  return {
    db,
    snapshotId: "snap-r3",
    revisionId: revId,
    costId: seededCostRuleId(db, "etf-w3"),
    rulesId: seededRulesVersionId(db),
    engineId: "execution-v1",
    code: "SH510300",
    strategy: "ma_cross",
    strategyParams: { fast: 2, slow: 3 },
    initialCapital: 10000,
    signalScript: undefined, // 缺省：evaluator 驱动（金叉序列确定性买/卖）
    ...o,
  };
}

/**
 * 造冻结链夹具：raw_revision + clean_revision（payload_std=整段日 K 序列 JSON）+ freezeSnapshot。
 * ★ store.ts 语义：逐 domain×instrument 只选一行修订 → payload_std 必须一次携带全部日 K 行；
 *   event_at=序列末日（市场日 ≤ as_of）。快照头由 freezeSnapshot 落库（不需要 seedSnapshot）。
 */
function freezeKlineChain(
  db: Database.Database,
  o: {
    code: string;
    days: { date: string; open: number; high: number; low: number; close: number }[];
    asOf: string;
    decisionAt: string;
    ingestedAt: string;
  },
): string {
  const src = db.prepare(`SELECT id FROM source_registry WHERE provider='tencent-tx' AND domain='daily-kline'`).get() as {
    id: number;
  };
  const payload = o.days.map((r) => ({ date: r.date, open: r.open, high: r.high, low: r.low, close: r.close, volume: 10000 }));
  const lastDay = o.days[o.days.length - 1]!.date;
  const raw = db
    .prepare(
      `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, published_at, ingested_at, response_digest, payload)
       VALUES (?, ?, 'daily-kline', ?, ?, ?, 'dg-r3', ?)`,
    )
    .run(src.id, o.code, lastDay, o.ingestedAt, o.ingestedAt, JSON.stringify(payload));
  const clean = db
    .prepare(`INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks) VALUES (?, 'tv-r3', '元', ?, '{}')`)
    .run(Number(raw.lastInsertRowid), JSON.stringify(payload));
  const fz = freezeSnapshot({
    asOf: o.asOf,
    decisionAt: o.decisionAt,
    universeId: "scan",
    domains: ["daily-kline"],
    revisionIds: [Number(clean.lastInsertRowid)],
    db,
  });
  return fz.snapshotId;
}

/** 造「同日更晚入库」的新修订（改写 payload 中指定日的 close；不重冻结——冻结清单只增不删） */
function addLaterRevision(
  db: Database.Database,
  o: { code: string; days: { date: string; open: number; high: number; low: number; close: number }[]; ingestedAt: string },
): number {
  const src = db.prepare(`SELECT id FROM source_registry WHERE provider='tencent-tx' AND domain='daily-kline'`).get() as {
    id: number;
  };
  const payload = o.days.map((r) => ({ date: r.date, open: r.open, high: r.high, low: r.low, close: r.close, volume: 10000 }));
  const lastDay = o.days[o.days.length - 1]!.date;
  const raw = db
    .prepare(
      `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, published_at, ingested_at, response_digest, payload)
       VALUES (?, ?, 'daily-kline', ?, ?, ?, 'dg-r3-later', ?)`,
    )
    .run(src.id, o.code, lastDay, o.ingestedAt, o.ingestedAt, JSON.stringify(payload));
  const clean = db
    .prepare(`INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks) VALUES (?, 'tv-r3', '元', ?, '{}')`)
    .run(Number(raw.lastInsertRowid), JSON.stringify(payload));
  return Number(clean.lastInsertRowid);
}

// ---------------------------------------------------------------------------
// P0 快照时点隔离（深化）：冻结载荷消费 + 活表仅显式降级
// ---------------------------------------------------------------------------

test("P0 冻结载荷：executeRun 消费 snapshot_item.payload_std——同日更晚入库行不改回测（直接破坏用例①）", () => {
  const db = freshMigratedDb();
  try {
    const days = crossDays("SH510300");
    insertKlines(db, days);
    // 冻结：decision_at=03-09 15:00，全部 9 日 ingested 14:55 ≤ decision → actual 冻结
    const snapId = freezeKlineChain(db, {
      code: "SH510300",
      days,
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
      ingestedAt: "2026-03-09T14:55:00+08:00",
    });
    const a = executeRun(engineInput(db, { snapshotId: snapId }));
    assert.ok(a.fills.some((f) => f.action === "buy" && !f.rejectReason), "前置：金叉序列应有买入");
    assert.ok(a.fills.some((f) => f.action === "sell" && !f.rejectReason), "前置：死叉序列应有卖出");

    // 攻击：同日（decision 15:00 之后）16:05 更晚入库的新修订（03-08 close 10→99）
    //       + 活表 kline_day 同步反映该行——冻结回测必须分毫不动。
    const later = days.map((r) => ({ ...r, close: r.date === "2026-03-08" ? 99 : r.close, high: r.date === "2026-03-08" ? 99 : r.high }));
    addLaterRevision(db, { code: "SH510300", days: later, ingestedAt: "2026-03-09T16:05:00+08:00" });
    db.prepare(`UPDATE kline_day SET close=99, high=99 WHERE code='SH510300' AND date='2026-03-08'`).run();

    const b = executeRun(engineInput(db, { snapshotId: snapId }));
    assert.equal(b.dataSource, "frozen", "快照有冻结清单时必须消费冻结载荷（dataSource=frozen）——活表读取实现此处红");
    assert.equal(b.degraded, false, "冻结路径非降级");
    assert.equal(canonicalJson(b.fills), canonicalJson(a.fills), "同日更晚入库行不得改回测：逐笔逐位一致（直接读活表实现此处红）");
    assert.equal(canonicalJson(b.equity), canonicalJson(a.equity), "同日更晚入库行不得改回测：逐日净值逐位一致");
  } finally {
    db.close();
  }
});

test("P0 冻结载荷：原 kline_day 行被改写（UPDATE 全表 99 元）→ 冻结回测逐位不变（直接破坏用例②）", () => {
  const db = freshMigratedDb();
  try {
    const days = crossDays("SH510300");
    insertKlines(db, days);
    const snapId = freezeKlineChain(db, {
      code: "SH510300",
      days,
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
      ingestedAt: "2026-03-09T14:55:00+08:00",
    });
    const a = executeRun(engineInput(db, { snapshotId: snapId }));
    assert.ok(a.fills.length > 0, "前置：基线有成交");

    // 攻击：活表全部行改写为 99 元（比单行更狠：信号/成交价/净值全变）——冻结回测必须不动
    db.prepare(`UPDATE kline_day SET open=99, high=99, low=99, close=99 WHERE code='SH510300'`).run();

    const b = executeRun(engineInput(db, { snapshotId: snapId }));
    assert.equal(b.dataSource, "frozen", "活表被改写后仍必须消费冻结载荷（dataSource=frozen）");
    assert.equal(canonicalJson(b.fills), canonicalJson(a.fills), "原行被改写不得改回测：逐笔逐位一致（直接读活表实现此处红）");
    assert.equal(canonicalJson(b.equity), canonicalJson(a.equity), "原行被改写不得改回测：逐日净值逐位一致");
    assert.equal(b.finalEquity, a.finalEquity, "终值逐位一致");
  } finally {
    db.close();
  }
});

test("P0 降级兜底：snapshot 无冻结清单（仅活表夹具）→ 显式标记 dataSource=live + degraded=true（不静默）", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-r3", "2026-03-31"); // 仅头行：无 snapshot_item 冻结清单
    insertKlines(db, crossDays("SH510300"));
    const res = executeRun(engineInput(db, {}));
    assert.equal(res.dataSource, "live", "无冻结清单必须显式降级读活表（dataSource=live）");
    assert.equal(res.degraded, true, "活表降级必须显式标记 degraded=true（PM：活表仅作显式降级兜底，不静默）");
    assert.ok(res.fills.length > 0, "降级路径功能不回退（金叉序列仍正常成交）");
  } finally {
    db.close();
  }
});

test("P0 A07 面：冻结快照下 POST 两跑夹活表改写 → 两 run 结果逐位一致 + 信封非降级", async () => {
  const { openDb, closeDb, getDb } = await import("../src/server/db.ts");
  const { createApp } = await import("../src/server/index.ts");
  closeDb();
  openDb({ file: ":memory:" });
  const db = getDb();
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr!.port}`;
  try {
    const days = crossDays("SH510300");
    insertKlines(db, days);
    const snapId = freezeKlineChain(db, {
      code: "SH510300",
      days,
      asOf: "2026-03-31",
      decisionAt: "2026-03-31T15:00:00+08:00",
      ingestedAt: "2026-03-31T14:55:00+08:00",
    });
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    db.prepare(`UPDATE strategy_revision SET params_json='{"fast":2,"slow":3}' WHERE id=?`).run(revId);
    const body = JSON.stringify({
      snapshotId: snapId,
      revisionId: revId,
      costId: seededCostRuleId(db, "etf-w3"),
      rulesId: seededRulesVersionId(db),
      engineId: "execution-v1",
      interval: "daily",
    });
    const post = async () =>
      await fetch(`${base}/api/v2/backtests`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    const r1 = await post();
    assert.equal(r1.status, 201, `首跑应 201，实际 ${r1.status}`);
    const b1 = (await r1.json()) as { ok: boolean; degraded: boolean; data: { jobId: number } };
    const g1 = await fetch(`${base}/api/v2/backtests/${b1.data.jobId}`);
    const run1 = (await g1.json()) as { data: { finalEquity: number; fills: unknown[]; equity: unknown[] } };

    // 活表改写（冻结后行被污染）
    db.prepare(`UPDATE kline_day SET open=99, high=99, low=99, close=99 WHERE code='SH510300'`).run();

    const r2 = await post();
    assert.equal(r2.status, 201);
    const b2 = (await r2.json()) as { ok: boolean; degraded: boolean; data: { jobId: number } };
    assert.equal(b2.degraded, false, "冻结快照路径信封不得降级（活表降级才标 degraded）");
    const g2 = await fetch(`${base}/api/v2/backtests/${b2.data.jobId}`);
    const run2 = (await g2.json()) as { data: { finalEquity: number; fills: unknown[]; equity: unknown[] } };
    assert.equal(run2.data.finalEquity, run1.data.finalEquity, "活表改写后第二跑终值必须逐位一致（A07 API 路径同锁）");
    assert.equal(canonicalJson(run2.data.fills), canonicalJson(run1.data.fills), "A07 API 路径逐笔逐位一致");
    assert.equal(canonicalJson(run2.data.equity), canonicalJson(run1.data.equity), "A07 API 路径逐日净值逐位一致");
  } finally {
    (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    server.close();
    closeDb();
    db.close();
  }
});

// ---------------------------------------------------------------------------
// P1 legacy 路径真验证 + 三路同判锁（shared / legacy / execution-v1）
// ---------------------------------------------------------------------------

test("P1 legacy 真路径：runBacktest(rows, params).t0 —— SZ159995 判 T+1（t0=false），SH511010 阳性对照判 T+0", () => {
  // 真实 legacy 入口（src/server/backtest.ts）：round-2 的「legacy」测试误调 executeRun，本轮补真路径
  const sz = runBacktest(flatDays("SZ159995", "2026-03-01", 30, 10), { strategy: "ma_cross", initialCapital: 100000, code: "SZ159995" });
  assert.equal(sz.t0, false, "SZ159995（W3 池）legacy 真路径必须判 T+1（t0=false）");
  assert.equal(isT0Instrument("SZ159995"), false, "shared 路径同判 T+1");
  // 阳性对照：白名单内 T0 品种 legacy 真路径确实判 T+0——证明 .t0 由真实实现计算而非恒 false
  const sh = runBacktest(flatDays("SH511010", "2026-03-01", 30, 10), { strategy: "ma_cross", initialCapital: 100000, code: "SH511010" });
  assert.equal(sh.t0, true, "SH511010（债券 ETF，白名单内）legacy 真路径必须判 T+0（t0=true 阳性对照）");
});

test("P1 三路同判锁：W3 池 14 只 shared(isT0Instrument)/legacy(runBacktest.t0)/execution-v1(T+1 拒单) 同标的同制度", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-r3w3", "2026-03-31");
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    db.prepare(`UPDATE strategy_revision SET params_json='{"fast":2,"slow":3}' WHERE id=?`).run(revId);
    for (const code of W3_POOL) {
      // 路 1：shared 判定器
      assert.equal(isT0Instrument(code), false, `${code} shared 必须判 T+1`);
      // 路 2：legacy 真路径
      const legacy = runBacktest(flatDays(code, "2026-03-01", 30, 10), { strategy: "ma_cross", initialCapital: 100000, code });
      assert.equal(legacy.t0, false, `${code} legacy runBacktest().t0 必须判 T+1（真路径，非 executeRun 冒名）`);
      // 路 3：execution-v1——同日 buy+exit 脚本 → 卖出命中 T_PLUS_1 拒单（T+1 制度语义）
      insertKlines(db, crossDays(code));
      const res = executeRun({
        db,
        snapshotId: "snap-r3w3",
        revisionId: revId,
        costId: seededCostRuleId(db, "etf-w3"),
        rulesId: seededRulesVersionId(db),
        engineId: "execution-v1",
        code,
        strategy: "ma_cross",
        strategyParams: { fast: 2, slow: 3 },
        initialCapital: 10000,
        signalScript: { "2026-03-02": ["buy", "exit"] },
      });
      const buy = res.fills.find((f) => f.action === "buy" && !f.rejectReason);
      assert.ok(buy, `${code} 前置：脚本买入应成交`);
      const sameDaySell = res.fills.find((f) => f.action === "sell" && f.tradeDate === buy!.tradeDate);
      assert.ok(
        sameDaySell && sameDaySell.rejectReason === "T_PLUS_1",
        `${code} execution-v1 同日卖出必须被 T_PLUS_1 拒单（三路同判：T+1 制度）`,
      );
    }
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// P1 run 复现性闭环（深化）：paramsJsonLocked 重放绕过 VERSION_CHANGED + v17 params_digest
// ---------------------------------------------------------------------------

test("P1 重放（引擎面）：paramsJsonLocked 重放语义=历史复现——registry 版本漂移不触发 VERSION_CHANGED 409", () => {
  const db = freshMigratedDb();
  try {
    seedSnapshot(db, "snap-r3", "2026-03-31");
    insertKlines(db, crossDays("SH510300"));
    const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
    db.prepare(`UPDATE strategy_revision SET params_json='{"fast":2,"slow":3}' WHERE id=?`).run(revId);
    db.prepare(
      `INSERT OR IGNORE INTO strategies (name, enabled, params_json, created_at, updated_at, params_version) VALUES ('ma_cross', 1, '{"fast":2,"slow":3}', ?, ?, 1)`,
    ).run(FIXED_NOW, FIXED_NOW);
    // registry 版本漂移：当前 params_version 1→5（历史 run 的 revision 停在 1）
    db.prepare(`UPDATE strategies SET params_version=5 WHERE name='ma_cross'`).run();

    // 受理语义（无锁定快照）：409 门禁仍在——新增 run 受 registry 门禁（现行为保持）
    assert.throws(
      () => executeRun(engineInput(db, { revisionId: revId, strategyParams: undefined })),
      /VERSION_CHANGED/,
      "无锁定快照的新执行仍受 VERSION_CHANGED 门禁（409 语义不回退）",
    );
    // 重放语义（paramsJsonLocked）：历史复现——必须绕过 409，参数只认 run 内快照
    const b = executeRun(engineInput(db, { revisionId: revId, strategyParams: undefined, paramsJsonLocked: '{"fast":2,"slow":3}' }));
    assert.equal(b.paramsJson, '{"fast":2,"slow":3}', "重放参数=run 内锁定快照（不回读 registry）");
    assert.ok(b.fills.some((f) => f.action === "buy" && !f.rejectReason), "重放正常执行（金叉成交）");
  } finally {
    db.close();
  }
});

test("P1 schema：TARGET_SCHEMA_VERSION=16（T07=v16 契约，v17 留给 T08）；run 表 v16 一次到位含 params_digest；幂等复跑+15→16 增量推进", () => {
  const db = freshMigratedDb();
  try {
    // PM 三轮复检（msg_f2d014a80d27 阻塞 4）：T07 占用 v17 违反任务书 v1.2 已冻结契约——
    // round-3 的 v17 追加步撤销，params_digest/provenance 并入 v16 建表 DDL（一次到位）。
    assert.ok(TARGET_SCHEMA_VERSION >= 16, "任务书 v1.2 §1/§3.8/§6/§7：T07=v16/T08=v17 禁越界" + "；T08 起演进 17（验证框架 protocol/validation 表；版本只增不减）");
    assert.ok(Number(db.pragma("user_version", { simple: true })) >= 16, "user_version 至少 16（T08 起演进 17）");
    const cols = (db.pragma("table_info(run)") as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes("params_digest"), "run 表必须有 params_digest 列（v16 一次到位）");
    // 幂等复跑：schema 零变化
    const before = (db.prepare(`SELECT type,name,sql FROM sqlite_master ORDER BY name`).all() as unknown[]).map((r) => JSON.stringify(r)).join("\n");
    runMigrations(db);
    const after = (db.prepare(`SELECT type,name,sql FROM sqlite_master ORDER BY name`).all() as unknown[]).map((r) => JSON.stringify(r)).join("\n");
    assert.equal(after, before, "复跑后 schema 零变化");
  } finally {
    db.close();
  }
  // 增量推进：v15 中点 → 16（不再有 v17）
  const t = makeTempDb("mig-v16-");
  const d = openDbFile(t.file);
  try {
    runMigrations(d, { targetVersion: 15 });
    assert.equal(Number(d.pragma("user_version", { simple: true })), 15, "v15 中点库应为 15");
    runMigrations(d);
    assert.ok(Number(d.pragma("user_version", { simple: true })) >= 16, "v15→v16+ 增量推进应成功（T08 起目标 17）");
    const cols = (d.pragma("table_info(run)") as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes("params_digest"), "增量推进后 run 也有 params_digest");
  } finally {
    d.close();
    removeTempDb(t);
  }
});

// ---------------------------------------------------------------------------
// P1 重放（DB 面）：API 路由 + GET 参数快照
// ---------------------------------------------------------------------------

/** API 夹具：withApp 单例库上种金叉序列 + 锁定 revision 参数 */
async function withApp(fn: (ctx: { base: string; db: Database.Database; close: () => Promise<void> }) => Promise<void>) {
  const { openDb, closeDb, getDb } = await import("../src/server/db.ts");
  const { createApp } = await import("../src/server/index.ts");
  closeDb();
  openDb({ file: ":memory:" });
  const db = getDb();
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr!.port}`;
  try {
    await fn({
      base,
      db,
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    });
  } finally {
    (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    server.close();
    closeDb();
  }
}

function seedR3Api(db: Database.Database): { snapshotId: string; revId: number; costId: number; rulesId: number } {
  seedSnapshot(db, "snap-r3-api", "2026-03-31");
  const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
  db.prepare(`UPDATE strategy_revision SET params_json='{"fast":2,"slow":3}' WHERE id=?`).run(revId);
  insertKlines(db, crossDays("SH510300"));
  return {
    snapshotId: "snap-r3-api",
    revId,
    costId: seededCostRuleId(db, "etf-w3"),
    rulesId: seededRulesVersionId(db),
  };
}

test("P1 重放（DB 面）：POST /:id/replay 改 registry 当前行+版本号后重放逐位复现（不受 409/当前 registry 影响）", async () => {
  await withApp(async ({ base, db, close }) => {
    const fx = seedR3Api(db);
    const postBody = JSON.stringify({
      snapshotId: fx.snapshotId,
      revisionId: fx.revId,
      costId: fx.costId,
      rulesId: fx.rulesId,
      engineId: "execution-v1",
      interval: "daily",
    });
    const created = await fetch(`${base}/api/v2/backtests`, { method: "POST", headers: { "Content-Type": "application/json" }, body: postBody });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as { data: { jobId: number } };
    const jobId = createdBody.data.jobId;
    const got1 = await fetch(`${base}/api/v2/backtests/${jobId}`);
    const run1 = (await got1.json()) as { data: { finalEquity: number; fills: unknown[]; equity: unknown[]; paramsJson: string } };
    assert.ok(run1.data.fills.length > 0, "前置：原 run 有成交");

    // 污染 registry：revision 行 params_json 改写 + registry 版本号递增（历史 run 停在旧版本）
    db.prepare(`UPDATE strategy_revision SET params_json='{"fast":9,"slow":40}' WHERE id=?`).run(fx.revId);
    db.prepare(`UPDATE strategies SET params_version=2 WHERE name='ma_cross'`).run();

    // 受理面 409 仍在（registry 门禁只管新增 run）
    const denied = await fetch(`${base}/api/v2/backtests`, { method: "POST", headers: { "Content-Type": "application/json" }, body: postBody });
    assert.equal(denied.status, 409, "污染后新增 run 应 409（门禁不回退）");

    // DB 重放：读 run 行 params_json，绕过 registry 门禁与当前值，逐位复现
    const rep = await fetch(`${base}/api/v2/backtests/${jobId}/replay`, { method: "POST" });
    assert.equal(rep.status, 200, `重放应 200，实际 ${rep.status}（路由未实现时 404 红）`);
    const repBody = (await rep.json()) as {
      ok: boolean;
      data: { matches: boolean; paramsJson: string; paramsDigest: string; finalEquity: number; fills: unknown[]; equity: unknown[] };
    };
    assert.equal(repBody.ok, true);
    assert.equal(repBody.data.matches, true, "重放结果必须与原 run 逐位一致（matches=true）");
    assert.equal(repBody.data.paramsJson, '{"fast":2,"slow":3}', "重放参数=run 内快照（非污染后的 9/40）");
    assert.equal(repBody.data.paramsDigest, sha256Hex('{"fast":2,"slow":3}'), "重放 digest=SHA-256(快照)");
    assert.equal(canonicalJson(repBody.data.fills), canonicalJson(run1.data.fills), "重放逐笔与原 run 逐位一致");
    assert.equal(canonicalJson(repBody.data.equity), canonicalJson(run1.data.equity), "重放逐日净值与原 run 逐位一致");
    assert.equal(repBody.data.finalEquity, run1.data.finalEquity, "重放终值逐位一致");
    await close();
  });
});

test("P1 重放（DB 面）：run 行 params_digest 落库非 NULL；GET 返回 paramsJson+paramsDigest 与 run 行一致", async () => {
  await withApp(async ({ base, db, close }) => {
    const fx = seedR3Api(db);
    const created = await fetch(`${base}/api/v2/backtests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        snapshotId: fx.snapshotId,
        revisionId: fx.revId,
        costId: fx.costId,
        rulesId: fx.rulesId,
        engineId: "execution-v1",
        interval: "daily",
      }),
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as { data: { jobId: number } };
    const jobId = createdBody.data.jobId;

    // DB 面：run 行 params_digest 落库（v16 一次到位列；persistRun 写入）
    const row = db.prepare(`SELECT params_json, params_digest FROM run WHERE id = ?`).get(jobId) as {
      params_json: string | null;
      params_digest: string | null;
    };
    assert.ok(row.params_json != null, "run.params_json 非 NULL");
    assert.ok(row.params_digest != null, "run.params_digest 非 NULL（v16 列；persistRun 必须写入）");
    assert.equal(row.params_digest, sha256Hex(row.params_json!), "digest=SHA-256(canonical params_json) 可独立复验");

    // API 面：GET 返回参数快照 + digest
    const got = await fetch(`${base}/api/v2/backtests/${jobId}`);
    assert.equal(got.status, 200);
    const run = (await got.json()) as { data: { paramsJson?: string; paramsDigest?: string } };
    assert.equal(run.data.paramsJson, row.params_json, "GET 必须返回参数快照（paramsJson）");
    assert.equal(run.data.paramsDigest, row.params_digest, "GET 必须返回参数 digest（paramsDigest）");
    await close();
  });
});
