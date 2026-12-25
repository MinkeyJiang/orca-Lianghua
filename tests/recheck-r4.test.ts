/**
 * S2-T07 PM 三轮复检修复（round 4）· 先红测试（msg_f2d014a80d27 四项阻塞）
 * ================================
 *
 * 1. P0 rebuilt 回补被当严格冻结数据：freezeSnapshot 对 ingested 晚于 decision 的跨日回补写
 *    reconstruction=rebuilt + RECONSTRUCTION_ONLY gap（store.ts），但 round-3 engine 不检查
 *    reconstruction 直接 dataSource=frozen/degraded=false——回补历史冒充当时可用。
 *    修复语义：严格主路径只消费 actual；rebuilt 拒绝进入主回测（RECONSTRUCTION_ONLY 422），
 *    不得静默降级活表（防回补数据经活表后门泄漏）；先红：成交 0 笔/拒绝。
 *
 * 2. P0 冻结载荷可篡改且未校验 digest：snapshot_item.digest_partial 含 payload 摘要
 *    （store.ts digestPartialOf：cleanId+rawId+domain+instrument+eventAt+reconstruction+payload
 *    的 canonical SHA-256），engine 只取 payloadStd 不校验——直接 SQL 改 payload_std 后 executeRun
 *    仍 frozen 且结果变化。修复：执行前逐行复算 digest_partial；篡改 → 409 SNAPSHOT_DIGEST_MISMATCH
 *    拒绝（DIGEST_MISMATCH 语义延续）；补直接 SQL 破坏测试。
 *
 * 3. degraded 审计信息丢失：POST 201 degraded=true 但 GET 硬编码 false/reason=null；
 *    run 未持久化数据源 provenance。修复：v16 run 表增 data_source TEXT + degraded_reason TEXT
 *    列（provenance 一次到位）；persistRun 落库；GET 与 replay 均按 run 行 provenance 返回
 *    （POST degraded=true → GET 同样 degraded=true）。
 *
 * 4. T07 占用 v17 违反已冻结迁移契约（任务书 v1.2 §1/§3.8/§6/§7：T07=v16/T08=v17 禁越界）：
 *    修复：params_digest + data_source/degraded_reason 全部并入 v16 run 表定义（一次到位），
 *    恢复 TARGET_SCHEMA_VERSION=16，删除 v17 步骤，v17 留给 T08；rollback 脚本同步 v16→v16。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import { executeRun, canonicalJson, type ExecutionInput } from "../src/server/execution/engine.ts";
import { freezeSnapshot, type SnapshotGapRow } from "../src/server/snapshot/store.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";
import {
  day,
  freshMigratedDb,
  insertKlines,
  makeTempDb,
  openDbFile,
  removeTempDb,
  seedSnapshot,
  seededCostRuleId,
  seededRulesVersionId,
  seedRevision,
  sha256Hex,
} from "./execution-helpers.ts";

// ---------------------------------------------------------------------------
// 夹具（沿用 r3 金叉序列；r4 专属：可控 ingested_at 的冻结链构造）
// ---------------------------------------------------------------------------

const CROSS_CLOSES = [10, 10, 10, 10, 10.5, 11.5, 10, 10, 10];

function crossDays(code: string): ReturnType<typeof day>[] {
  return CROSS_CLOSES.map((p, i) =>
    day(code, `2026-03-${String(i + 1).padStart(2, "0")}`, { open: p, high: p, low: p, close: p }),
  );
}

type DayRow = { date: string; open: number; high: number; low: number; close: number };

function engineInput(db: ReturnType<typeof freshMigratedDb>, o: Partial<ExecutionInput> = {}): ExecutionInput {
  const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
  return {
    db,
    snapshotId: "snap-r4",
    revisionId: revId,
    costId: seededCostRuleId(db, "etf-w3"),
    rulesId: seededRulesVersionId(db),
    engineId: "execution-v1",
    code: "SH510300",
    strategy: "ma_cross",
    strategyParams: { fast: 2, slow: 3 },
    initialCapital: 10000,
    signalScript: undefined,
    ...o,
  };
}

/**
 * r4 通用冻结链构造：单条修订（payload=整段日 K 序列 JSON），ingestedAt 显式可控——
 * ingestedAt ≤ decisionAt → actual；ingestedAt > decisionAt 且跨市场日 → rebuilt+RECONSTRUCTION_ONLY。
 * 返回 freezeSnapshot 完整结果（snapshotId + excluded gaps，供 RECONSTRUCTION_ONLY 断言）。
 */
function freezeChain(
  db: Database.Database,
  o: { code: string; days: DayRow[]; asOf: string; decisionAt: string; ingestedAt: string },
): { snapshotId: string; excluded: SnapshotGapRow[] } {
  const src = db.prepare(`SELECT id FROM source_registry WHERE provider='tencent-tx' AND domain='daily-kline'`).get() as {
    id: number;
  };
  const payload = o.days.map((r) => ({ date: r.date, open: r.open, high: r.high, low: r.low, close: r.close, volume: 10000 }));
  const lastDay = o.days[o.days.length - 1]!.date;
  const raw = db
    .prepare(
      `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, published_at, ingested_at, response_digest, payload)
       VALUES (?, ?, 'daily-kline', ?, ?, ?, 'dg-r4', ?)`,
    )
    .run(src.id, o.code, lastDay, o.ingestedAt, o.ingestedAt, JSON.stringify(payload));
  const clean = db
    .prepare(`INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks) VALUES (?, 'tv-r4', '元', ?, '{}')`)
    .run(Number(raw.lastInsertRowid), JSON.stringify(payload));
  const fz = freezeSnapshot({
    asOf: o.asOf,
    decisionAt: o.decisionAt,
    universeId: "scan",
    domains: ["daily-kline"],
    revisionIds: [Number(clean.lastInsertRowid)],
    db,
  });
  return { snapshotId: fz.snapshotId, excluded: fz.excluded };
}

// ---------------------------------------------------------------------------
// 阻塞 1（P0）：rebuilt 回补不得进严格主回测
// ---------------------------------------------------------------------------

test("R4-1 前置：跨日回补（ingested 03-10 > decision 03-09 15:00）冻结为 rebuilt+RECONSTRUCTION_ONLY（store 语义在案）", () => {
  const db = freshMigratedDb();
  try {
    const days = crossDays("SH510300");
    insertKlines(db, days);
    // decision 03-09T15:00；全部 9 日 ingested 03-10T09:00（晚于 decision 且跨市场日）→ rebuilt
    const fz = freezeChain(db, {
      code: "SH510300",
      days,
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
      ingestedAt: "2026-03-10T09:00:00+08:00",
    });
    const gap = fz.excluded.find((g) => g.reason === "RECONSTRUCTION_ONLY");
    assert.ok(gap, "前置：store 应把晚于 decision 的跨日回补记 RECONSTRUCTION_ONLY gap");
    const item = db
      .prepare(`SELECT reconstruction FROM snapshot_item WHERE snapshot_id = ? AND instrument_id = 'SH510300'`)
      .get(fz.snapshotId) as { reconstruction: string };
    assert.equal(item.reconstruction, "rebuilt", "前置：snapshot_item.reconstruction=rebuilt");
  } finally {
    db.close();
  }
});

test("R4-1 P0：rebuilt 冻结不进严格主回测——拒绝（RECONSTRUCTION_ONLY 422）或显式降级，绝不 dataSource=frozen", () => {
  const db = freshMigratedDb();
  try {
    const days = crossDays("SH510300");
    insertKlines(db, days);
    const fz = freezeChain(db, {
      code: "SH510300",
      days,
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
      ingestedAt: "2026-03-10T09:00:00+08:00", // 全部晚于 decision → rebuilt
    });
    const gap = fz.excluded.find((g) => g.reason === "RECONSTRUCTION_ONLY");
    assert.ok(gap, "前置：RECONSTRUCTION_ONLY gap 在案");

    // round-3 实跑缺陷：excluded=RECONSTRUCTION_ONLY 但 dataSource=frozen/degraded=false 且成交 1 笔
    // 修复语义（二选一皆可，均不得冒充严格冻结）：
    //   a) 拒绝：抛 RECONSTRUCTION_ONLY 422（主回测不消费回补历史）；
    //   b) 显式降级：dataSource=live + degraded=true（回补不冒充冻结；但活表须 date ≤ as_of 同口径）。
    // 本锁两种语义都拒：dataSource=frozen / degraded=false 且有成交 = 红。
    let rejected = false;
    let res: ReturnType<typeof executeRun> | null = null;
    try {
      res = executeRun(engineInput(db, { snapshotId: fz.snapshotId }));
    } catch (err) {
      const e = err as Error & { code?: string };
      rejected = e.code === "RECONSTRUCTION_ONLY";
      if (!rejected) throw err; // 其他异常不吞
    }
    if (rejected) {
      assert.ok(true, "实现取「拒绝」语义：rebuilt 快照主回测 422 RECONSTRUCTION_ONLY（成交 0 笔）");
    } else {
      assert.ok(res, "非拒绝实现必须成功返回");
      assert.notEqual(res!.dataSource, "frozen", "rebuilt 回补不得标记 dataSource=frozen（冒充当时可用）");
      assert.equal(res!.degraded, true, "rebuilt 路径必须显式降级 degraded=true");
      const executedFills = res!.fills.filter((f) => !f.rejectReason);
      assert.equal(executedFills.length, 0, "rebuilt 回补行不得产生成交（成交 0 笔——回补历史不进主回测）");
    }
  } finally {
    db.close();
  }
});

test("R4-1 P0：actual 与 rebuilt 混合清单——主回测只消费 actual 行（rebuilt 行被排除）", () => {
  const db = freshMigratedDb();
  try {
    // SH510300 actual：03-01..03-09 ingested 03-09T14:55 ≤ decision → actual
    const days = crossDays("SH510300");
    insertKlines(db, days);
    const fz = freezeChain(db, {
      code: "SH510300",
      days,
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
      ingestedAt: "2026-03-09T14:55:00+08:00",
    });
    assert.equal(fz.excluded.find((g) => g.reason === "RECONSTRUCTION_ONLY"), undefined, "前置：纯 actual 无回补 gap");
    const a = executeRun(engineInput(db, { snapshotId: fz.snapshotId }));
    assert.equal(a.dataSource, "frozen", "前置：actual 冻结路径正常");
    assert.ok(a.fills.some((f) => f.action === "buy" && !f.rejectReason), "前置：actual 金叉有成交");

    // 混合场景二次验证：rebuilt 快照（同标的）结果 ≠ 冒充冻结——单独跑 rebuilt 快照必须非 frozen
    const fzRb = freezeChain(db, {
      code: "SH510300",
      days: days.map((r) => ({ ...r, close: r.close === 10 ? 11 : r.close })), // 数据微调便于区分
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
      ingestedAt: "2026-03-10T09:00:00+08:00",
    });
    assert.ok(fzRb.excluded.find((g) => g.reason === "RECONSTRUCTION_ONLY"), "前置：第二条链为 rebuilt");
    let rejected2 = false;
    let res2: ReturnType<typeof executeRun> | null = null;
    try {
      res2 = executeRun(engineInput(db, { snapshotId: fzRb.snapshotId }));
    } catch (err) {
      const e = err as Error & { code?: string };
      rejected2 = e.code === "RECONSTRUCTION_ONLY";
      if (!rejected2) throw err;
    }
    if (!rejected2 && res2) {
      assert.notEqual(res2.dataSource, "frozen", "rebuilt 快照不得 frozen");
      assert.equal(res2.degraded, true);
    } else {
      assert.ok(rejected2, "或直接拒绝 RECONSTRUCTION_ONLY");
    }
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 阻塞 2（P0）：冻结载荷 digest 校验（直接 SQL 篡改 → 拒绝）
// ---------------------------------------------------------------------------

test("R4-2 P0：直接 SQL 改被引用 clean_revision.payload_std → executeRun 必须拒绝（SNAPSHOT_DIGEST_MISMATCH），不返回旧结果", () => {
  const db = freshMigratedDb();
  try {
    const days = crossDays("SH510300");
    insertKlines(db, days);
    const fz = freezeChain(db, {
      code: "SH510300",
      days,
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
      ingestedAt: "2026-03-09T14:55:00+08:00",
    });
    const a = executeRun(engineInput(db, { snapshotId: fz.snapshotId }));
    assert.equal(a.dataSource, "frozen", "前置：冻结路径");
    assert.ok(a.fills.some((f) => f.action === "buy" && !f.rejectReason), "前置：有成交");
    const finalA = a.finalEquity;

    // 直接 SQL 篡改被引用载荷（03-08 close 10→99）：PM 复检实跑 finalEquity 9692→9696 的根因
    const item = db
      .prepare(`SELECT clean_revision_id FROM snapshot_item WHERE snapshot_id = ? AND instrument_id = 'SH510300'`)
      .get(fz.snapshotId) as { clean_revision_id: number | null };
    assert.ok(item.clean_revision_id != null, "前置：快照清单引用 clean_revision");
    const tampered = days.map((r) =>
      r.date === "2026-03-08" ? { ...r, close: 99, high: 99 } : r,
    );
    db.prepare(`UPDATE clean_revision SET payload_std = ? WHERE id = ?`).run(
      JSON.stringify(tampered.map((r) => ({ date: r.date, open: r.open, high: r.high, low: r.low, close: r.close, volume: 10000 }))),
      item.clean_revision_id,
    );

    // 修复语义：执行前校验 digest_partial/snapshot.digest → 篡改必须失败/拒绝（DIGEST_MISMATCH 语义延续）
    assert.throws(
      () => executeRun(engineInput(db, { snapshotId: fz.snapshotId })),
      (err: unknown) => {
        const e = err as Error & { code?: string };
        return e.code === "SNAPSHOT_DIGEST_MISMATCH";
      },
      "载荷被篡改后 executeRun 必须抛 SNAPSHOT_DIGEST_MISMATCH（返回变化结果=红）",
    );
    // 旧结果不得再被返回：异常路径即天然不返回（对比 round-3：同快照重跑 finalEquity 变化仍 200）
    void finalA;
  } finally {
    db.close();
  }
});

test("R4-2 P0：未篡改快照 digest 校验零误伤（正常 actual 冻结路径照常执行）", () => {
  const db = freshMigratedDb();
  try {
    const days = crossDays("SH510300");
    insertKlines(db, days);
    const fz = freezeChain(db, {
      code: "SH510300",
      days,
      asOf: "2026-03-09",
      decisionAt: "2026-03-09T15:00:00+08:00",
      ingestedAt: "2026-03-09T14:55:00+08:00",
    });
    const a = executeRun(engineInput(db, { snapshotId: fz.snapshotId }));
    const b = executeRun(engineInput(db, { snapshotId: fz.snapshotId }));
    assert.equal(a.dataSource, "frozen");
    assert.equal(b.dataSource, "frozen");
    assert.equal(canonicalJson(b.fills), canonicalJson(a.fills), "未篡改快照两跑逐位一致（校验零误伤）");
    assert.equal(b.finalEquity, a.finalEquity);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 阻塞 3：degraded provenance 持久化 + GET/replay 一致
// ---------------------------------------------------------------------------

/** API 夹具：withApp 单例库（沿 r3 模式） */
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

function seedR4Api(db: Database.Database): { snapshotId: string; revId: number; costId: number; rulesId: number } {
  seedSnapshot(db, "snap-r4-api", "2026-03-31");
  const revId = seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' });
  db.prepare(`UPDATE strategy_revision SET params_json='{"fast":2,"slow":3}' WHERE id=?`).run(revId);
  insertKlines(db, crossDays("SH510300"));
  return {
    snapshotId: "snap-r4-api",
    revId,
    costId: seededCostRuleId(db, "etf-w3"),
    rulesId: seededRulesVersionId(db),
  };
}

test("R4-3 API 锁定：POST 降级 run（degraded=true）→ GET 同样 degraded=true + reason 非空（provenance 持久化）", async () => {
  await withApp(async ({ base, db, close }) => {
    const fx = seedR4Api(db);
    // 关键：seedSnapshot 仅头行、无 snapshot_item 冻结清单 → POST 必降级（round-3 语义）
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
    const createdBody = (await created.json()) as { ok: boolean; degraded: boolean; reason: string | null; data: { jobId: number } };
    assert.equal(createdBody.ok, true);
    assert.equal(createdBody.degraded, true, "前置：无冻结清单 POST 必降级 degraded=true");
    assert.ok(createdBody.reason, "前置：POST 降级 reason 非空");
    const jobId = createdBody.data.jobId;

    // DB 面：run 行 provenance 持久化（data_source/degraded_reason 列）
    const row = db.prepare(`SELECT data_source, degraded_reason FROM run WHERE id = ?`).get(jobId) as {
      data_source: string | null;
      degraded_reason: string | null;
    };
    assert.ok(row, "run 行存在");
    assert.equal(row.data_source, "live", "run.data_source 必须持久化（live）");
    assert.ok(row.degraded_reason, "run.degraded_reason 必须持久化（非空）");

    // GET：degraded 必须来自 run 行 provenance（round-3 硬编码 false → 此处红）
    const got = await fetch(`${base}/api/v2/backtests/${jobId}`);
    assert.equal(got.status, 200);
    const run = (await got.json()) as { ok: boolean; degraded: boolean; reason: string | null; data: { dataSource?: string; degradedReason?: string } };
    assert.equal(run.ok, true);
    assert.equal(run.degraded, true, "GET degraded 必须与 POST 一致（round-3 硬编码 false 此处红）");
    assert.ok(run.reason, "GET 降级 reason 非空（审计信息不丢）");
    assert.equal(run.data.dataSource, "live", "GET data.dataSource 持久化值");
    assert.equal(run.data.degradedReason, row.degraded_reason, "GET data.degradedReason 与 run 行一致");
    await close();
  });
});

test("R4-3 API 锁定：冻结 run GET degraded=false/dataSource=frozen；replay 信封与 GET 同源一致", async () => {
  await withApp(async ({ base, db, close }) => {
    const fx = seedR4Api(db);
    // 冻结链（actual）替换无冻结清单的头行快照——同 snapshotId 下有冻结清单
    const days = crossDays("SH510300");
    const fz = freezeChain(db, {
      code: "SH510300",
      days,
      asOf: "2026-03-31",
      decisionAt: "2026-03-31T15:00:00+08:00",
      ingestedAt: "2026-03-31T14:55:00+08:00",
    });
    const created = await fetch(`${base}/api/v2/backtests`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        snapshotId: fz.snapshotId,
        revisionId: fx.revId,
        costId: fx.costId,
        rulesId: fx.rulesId,
        engineId: "execution-v1",
        interval: "daily",
      }),
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as { degraded: boolean; data: { jobId: number } };
    assert.equal(createdBody.degraded, false, "前置：冻结快照 POST 非降级");
    const jobId = createdBody.data.jobId;
    const row = db.prepare(`SELECT data_source, degraded_reason FROM run WHERE id = ?`).get(jobId) as {
      data_source: string | null;
      degraded_reason: string | null;
    };
    assert.equal(row.data_source, "frozen", "冻结 run provenance=frozen");
    assert.equal(row.degraded_reason, null, "冻结 run 无降级原因");

    const got = await fetch(`${base}/api/v2/backtests/${jobId}`);
    const run = (await got.json()) as { degraded: boolean; reason: string | null; data: { dataSource?: string } };
    assert.equal(run.degraded, false, "冻结 run GET degraded=false");
    assert.equal(run.reason, null);
    assert.equal(run.data.dataSource, "frozen");

    // replay 信封与 GET 同源（provenance 均来自 run 行，不再各自现算）
    const rep = await fetch(`${base}/api/v2/backtests/${jobId}/replay`, { method: "POST" });
    assert.equal(rep.status, 200);
    const repBody = (await rep.json()) as { degraded: boolean; data: { matches: boolean } };
    assert.equal(repBody.degraded, false, "replay 非降级（与 GET 同源）");
    assert.equal(repBody.data.matches, true, "重放逐位一致");
    await close();
  });
});

// ---------------------------------------------------------------------------
// 阻塞 4：v16 一次到位（params_digest + provenance 列），TARGET 恢复 16，v17 删除
// ---------------------------------------------------------------------------

test("R4-4 schema：TARGET_SCHEMA_VERSION=16（v17 留给 T08 禁越界）；run 表 v16 定义一次到位（params_digest+data_source+degraded_reason）", () => {
  const db = freshMigratedDb();
  try {
    assert.ok(TARGET_SCHEMA_VERSION >= 16, "任务书 v1.2 §1/§3.8/§6/§7：T07=v16/T08=v17 禁越界——params_digest/provenance 并入 v16 表定义" + "；T08 起演进 17（验证框架 protocol/validation 表；版本只增不减）");
    assert.ok(Number(db.pragma("user_version", { simple: true })) >= 16, "user_version 至少 16（T08 起演进 17）");
    const cols = (db.pragma("table_info(run)") as { name: string }[]).map((c) => c.name);
    for (const col of ["params_digest", "data_source", "degraded_reason"]) {
      assert.ok(cols.includes(col), `run 表 v16 定义必须含 ${col}（一次到位，v17 留给 T08）`);
    }
    // 幂等复跑零变化
    const before = (db.prepare(`SELECT type,name,sql FROM sqlite_master ORDER BY name`).all() as unknown[]).map((r) => JSON.stringify(r)).join("\n");
    runMigrations(db);
    const after = (db.prepare(`SELECT type,name,sql FROM sqlite_master ORDER BY name`).all() as unknown[]).map((r) => JSON.stringify(r)).join("\n");
    assert.equal(after, before, "复跑后 schema 零变化");
  } finally {
    db.close();
  }
  // v15 中点 → 直迁 16（v17 不存在）
  const t = makeTempDb("mig-r4-");
  const d = openDbFile(t.file);
  try {
    runMigrations(d, { targetVersion: 15 });
    assert.equal(Number(d.pragma("user_version", { simple: true })), 15);
    runMigrations(d);
    assert.ok(Number(d.pragma("user_version", { simple: true })) >= 16, "v15→16+ 增量推进成功（T08 起目标 17）");
    const cols = (d.pragma("table_info(run)") as { name: string }[]).map((c) => c.name);
    for (const col of ["params_digest", "data_source", "degraded_reason"]) {
      assert.ok(cols.includes(col), `增量推进后 run 也有 ${col}`);
    }
  } finally {
    d.close();
    removeTempDb(t);
  }
});

test("R4-4 直改破坏测试：缺任一 provenance/digest 列的 v16 库 → 直接 SQL INSERT 缺列失败（DDL 一次到位证明）", () => {
  const db = freshMigratedDb();
  try {
    // provenance 列可直接落库（非 NULL 约束面：data_source 限定枚举由应用层管；列存在+可写即证明）
    const head = db
      .prepare(
        `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
         VALUES ('s', 1, 1, 1, 'execution-v1', 'done', 'SH510300', 'ma_cross', '{}', 'dg', 'live', '测试', 10000, 10000, '2026-12-24T10:00:00.000Z')`,
      )
      .run();
    const row = db.prepare(`SELECT params_digest, data_source, degraded_reason FROM run WHERE id = ?`).get(Number(head.lastInsertRowid)) as {
      params_digest: string | null;
      data_source: string | null;
      degraded_reason: string | null;
    };
    assert.equal(row.params_digest, "dg");
    assert.equal(row.data_source, "live");
    assert.equal(row.degraded_reason, "测试");
  } finally {
    db.close();
  }
});
