/**
 * S1-T06 QA-B1 二轮 · 残留四族幂等 + API rebuilt + scan 时钟推进 —— 失败测试先行
 * ================================
 * QA 二轮复验（报告 §11.2/§11.4）坐实：首轮修复后 `selectedRevisionIds` 可见性过滤
 * 只查 `ingestedAt ≤ decisionAt`，与主流程三条约束不一致——
 *   ① publishedAt ≤ decisionAt（主流程 store.ts :281）
 *   ② eventAt 市场日 ≤ asOf（主流程 :288）
 *   ③ conflict(open) 同域同标的整组排除（主流程 :267-276）
 * 且 rebuilt 行（ingested > decisionAt、主流程会以 reconstruction='rebuilt' 进清单的
 * 不可见修订）在「选中集」口径下表达为空（被 :456 滤除 → selected=[]），与存储清单
 * （含 rebuilt 行）恒不等 → 同输入复跑比对恒不等 → 重复建头。
 *
 * QA 实证 5 处（隔离库，各变体首冻语义均正确，缺陷纯在幂等复跑）：
 *   R1 rebuilt 回补（heads 1→2→3）
 *   R2 published 晚到（heads 1→2→3）
 *   R3 未来事件日（heads 1→2→3）
 *   R4 open conflict（heads 1→2→3）
 *   P5 API rebuilt 变体（POST ×2 → 201/201 不同 id、heads 1→2）
 *
 * 另补 §11.4 观察项：「decisionAt 推进的重扫复用」用例（生产重扫时钟推进下
 * scan.ts:848 比对是承重墙——store 层幂等查头按 decision_at miss，只有 scan 层
 * 复用判定能挡住重复建头；必须用真实 runScan e2e 形态，直调 freezeSnapshotForScan
 * 会被 store 层兜住而失真）。
 *
 * 修复要求：selectedRevisionIds 可见性/覆盖语义与主流程完全一致（抽共用谓词），
 * rebuilt 行按主流程口径参与比对；R1-R4+P5 全部幂等命中（同 id、heads 恒 1）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import express from "express";
import type { Server } from "node:http";
import { runMigrations } from "../src/server/migrations.ts";
import { createSnapshotRouter } from "../src/server/snapshot/routes.ts";
import { freezeSnapshot, pointInTimeQuery } from "../src/server/snapshot/store.ts";

/** :memory: 真迁移库（v1..v13 全量） */
function freshDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

function srcId(db: Database.Database, domain = "daily-kline"): number {
  const r = db
    .prepare(`SELECT id FROM source_registry WHERE provider='tencent-tx' AND domain=?`)
    .get(domain) as { id: number };
  return r.id;
}

/** 修订链行（raw + clean；payload = K 线 OHLCV） */
function addRevision(
  db: Database.Database,
  o: {
    instrumentId?: string;
    domain?: string;
    eventAt?: string;
    publishedAt?: string | null;
    ingestedAt: string;
    payload?: unknown;
    isolated?: boolean;
  },
): { rawId: number; cleanId: number } {
  const raw = db
    .prepare(
      `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, published_at, ingested_at, response_digest, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      srcId(db, o.domain ?? "daily-kline"),
      o.instrumentId ?? "SH600519",
      o.domain ?? "daily-kline",
      o.eventAt ?? "2026-12-18",
      o.publishedAt ?? null,
      o.ingestedAt,
      `dg-${o.ingestedAt}`,
      JSON.stringify(o.payload ?? { close: 1700 }),
    );
  const rawId = Number(raw.lastInsertRowid);
  const clean = db
    .prepare(
      `INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks, isolated)
       VALUES (?, 'tv1', '元', ?, '{}', ?)`,
    )
    .run(rawId, JSON.stringify(o.payload ?? { close: 1700 }), o.isolated ? 1 : 0);
  return { rawId: rawId, cleanId: Number(clean.lastInsertRowid) };
}

function headsOf(db: Database.Database, universe: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM snapshot WHERE universe_id = ?`).get(universe) as { n: number }).n;
}

const D = "2026-12-18";

function appWithRouter(db: Database.Database): express.Express {
  const app = express();
  app.use(express.json());
  app.use(createSnapshotRouter({ db }));
  return app;
}

async function listen(app: express.Express): Promise<{ server: Server; base: string }> {
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { server, base };
}

async function postSnapshots(
  base: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: { ok: boolean; data?: { snapshotId: string }; code?: string } }> {
  const res = await fetch(`${base}/api/v2/snapshots`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as never };
}

/** R1-R4 共用骨架：首冻语义断言（pre）+ 同输入三冻幂等断言（契约 07） */
function assertIdempotentRepeats(
  db: Database.Database,
  universe: string,
  s1: { snapshotId: string },
  s2: { snapshotId: string },
  s3: { snapshotId: string },
  n0: number,
): void {
  assert.equal(s2.snapshotId, s1.snapshotId, "同输入二次冻结 → 同 snapshotId（契约 07）");
  assert.equal(s3.snapshotId, s1.snapshotId, "同输入三次冻结 → 同 snapshotId");
  assert.equal(headsOf(db, universe), n0, `快照头数恒 ${n0}（QA 实测 1→2→3 重复建头 → B1 残留）：实得 ${headsOf(db, universe)}`);
}

// ---------------------------------------------------------------------------
// R1：rebuilt 回补（ingested > decisionAt 跨市场日；主流程单列 rebuilt + RECONSTRUCTION_ONLY）
// ---------------------------------------------------------------------------

test("QA-B1R2 R1：rebuilt 回补输入——同输入三次冻结幂等（首冻 rebuilt 语义保持，QA 实测 heads 1→2→3）", () => {
  const db = freshDb();
  // 回补：事件日 12-10，入库 12-17T02:00Z > decisionAt 12-16T15:00Z（且跨市场日 → rebuilt）
  const vb = addRevision(db, { eventAt: "2026-12-10", ingestedAt: "2026-12-17T02:00:00Z", payload: { close: 10.0 } }).cleanId;
  const input = { asOf: D, decisionAt: "2026-12-16T15:00:00Z", universeId: "r1", domains: ["daily-kline"], revisionIds: [vb], db };
  const s1 = freezeSnapshot(input);
  // 首冻语义保持（QA 实证正确，修复不得改动）
  const rows = pointInTimeQuery({ snapshotId: s1.snapshotId, db, domain: "daily-kline" });
  assert.equal(rows.length, 1, "rebuilt 单列清单行");
  assert.equal(rows[0]!.reconstruction, "rebuilt", "reconstruction=rebuilt（不冒充当时可用）");
  assert.equal(rows[0]!.cleanRevisionId, vb);
  assert.ok(s1.excluded.some((g) => g.reason === "RECONSTRUCTION_ONLY"), "RECONSTRUCTION_ONLY gap");
  // 幂等复跑（QA 实测 1→2→3 FAIL）
  const n0 = headsOf(db, "r1");
  const s2 = freezeSnapshot(input);
  const s3 = freezeSnapshot(input);
  assertIdempotentRides(db, "r1", s1, s2, s3, n0);
  db.close();
});

// ---------------------------------------------------------------------------
// R2：published 晚到（publishedAt > decisionAt、ingestedAt 可见；主流程零行 + NO_REVISION）
// ---------------------------------------------------------------------------

test("QA-B1R2 R2：published 晚到——同输入三次冻结幂等（首冻零行+NO_REVISION，QA 实测 heads 1→2→3）", () => {
  const db = freshDb();
  const vp = addRevision(db, { eventAt: D, publishedAt: "2026-12-16T12:00:00Z", ingestedAt: "2026-12-16T07:00:00Z", payload: { close: 9.9 } }).cleanId;
  const input = { asOf: D, decisionAt: "2026-12-16T10:00:00Z", universeId: "r2", domains: ["daily-kline"], revisionIds: [vp], db };
  const s1 = freezeSnapshot(input);
  const rows = pointInTimeQuery({ snapshotId: s1.snapshotId, db, domain: "daily-kline" });
  assert.equal(rows.length, 0, "published > decisionAt → 不入清单（不冒充可用）");
  assert.ok(s1.excluded.some((g) => g.reason === "NO_REVISION"), "NO_REVISION gap");
  const n0 = headsOf(db, "r2");
  const s2 = freezeSnapshot(input);
  const s3 = freezeSnapshot(input);
  assertIdempotentRides(db, "r2", s1, s2, s3, n0);
  db.close();
});

// ---------------------------------------------------------------------------
// R3：未来事件日（eventAt > asOf、ingestedAt 可见；主流程零行 + NO_REVISION）
// ---------------------------------------------------------------------------

test("QA-B1R2 R3：未来事件日——同输入三次冻结幂等（首冻零行+NO_REVISION 不引用未来行，QA 实测 heads 1→2→3）", () => {
  const db = freshDb();
  const vf = addRevision(db, { eventAt: "2026-12-20", ingestedAt: "2026-12-16T09:00:00Z", payload: { close: 11 } }).cleanId;
  const input = { asOf: D, decisionAt: "2026-12-16T10:00:00Z", universeId: "r3", domains: ["daily-kline"], revisionIds: [vf], db };
  const s1 = freezeSnapshot(input);
  const rows = pointInTimeQuery({ snapshotId: s1.snapshotId, db, domain: "daily-kline" });
  assert.equal(rows.length, 0, "eventAt > asOf → 不引用未来行");
  assert.ok(s1.excluded.some((g) => g.reason === "NO_REVISION"), "NO_REVISION gap");
  const n0 = headsOf(db, "r3");
  const s2 = freezeSnapshot(input);
  const s3 = freezeSnapshot(input);
  assertIdempotentRides(db, "r3", s1, s2, s3, n0);
  db.close();
});

// ---------------------------------------------------------------------------
// R4：open conflict（同域同标的 open 冲突；主流程整组排除 → 零行 + CONFLICT）
// ---------------------------------------------------------------------------

test("QA-B1R2 R4：open conflict 整组排除——同输入三次冻结幂等（首冻零行+CONFLICT，QA 实测 heads 1→2→3）", () => {
  const db = freshDb();
  const vc = addRevision(db, { eventAt: D, ingestedAt: "2026-12-16T09:00:00Z", payload: { close: 10.4 } }).cleanId;
  db.prepare(
    `INSERT INTO conflict (domain, instrument_id, event_at, candidates, tolerance, created_at)
     VALUES ('daily-kline', 'SH600519', ?, '{}', '{}', '2026-12-16T09:30:00Z')`,
  ).run(D);
  const input = { asOf: D, decisionAt: "2026-12-16T10:00:00Z", universeId: "r4", domains: ["daily-kline"], revisionIds: [vc], db };
  const s1 = freezeSnapshot(input);
  const rows = pointInTimeQuery({ snapshotId: s1.snapshotId, db, domain: "daily-kline" });
  assert.equal(rows.length, 0, "open conflict → 清单零行（整组排除，不冒充可用）");
  assert.ok(s1.excluded.some((g) => g.reason === "CONFLICT"), "CONFLICT gap");
  const n0 = headsOf(db, "r4");
  const s2 = freezeSnapshot(input);
  const s3 = freezeSnapshot(input);
  assertIdempotentRides(db, "r4", s1, s2, s3, n0);
  db.close();
});

// ---------------------------------------------------------------------------
// P5：API 层 rebuilt 变体（QA 实测 POST ×2 → 201/201 不同 id、heads 1→2）
// ---------------------------------------------------------------------------

test("QA-B1R2 P5：API rebuilt 变体——同 body 二次 POST → 200 同 id、heads 不增（QA 实测 201/201）", async () => {
  const db = freshDb();
  const vb = addRevision(db, { eventAt: "2026-12-10", ingestedAt: "2026-12-17T02:00:00Z", payload: { close: 10.0 } }).cleanId;
  const app = appWithRouter(db);
  const { server, base } = await listen(app);
  try {
    const body = {
      asOf: D,
      decisionAt: "2026-12-16T15:00:00Z",
      universeId: "p5",
      domains: ["daily-kline"],
      revisionIds: [vb],
    };
    const r1 = await postSnapshots(base, body);
    assert.equal(r1.status, 201, "首建 201（rebuilt 行计入 availableRowCount）");
    const n1 = headsOf(db, "p5");
    const r2 = await postSnapshots(base, body);
    assert.equal(r2.status, 200, `同输入二次 POST 应 200（QA 实测 201 → B1 残留）：实得 ${r2.status}`);
    assert.equal(r2.body.data?.snapshotId, r1.body.data?.snapshotId, "幂等返回同 snapshotId");
    assert.equal(headsOf(db, "p5"), n1, `heads 不增（QA 实测 1→2 → B1 残留）：实得 ${headsOf(db, "p5")}`);
  } finally {
    server.close();
    db.close();
  }
});

// ---------------------------------------------------------------------------
// §11.4 观察项：decisionAt 推进的重扫复用（真实 runScan e2e——store 层幂等查头按
// decision_at miss，只有 scan 层复用判定（selectedRevisionIds 承重）能挡重复建头）
// ---------------------------------------------------------------------------

test("QA-B1R2 SCAN：decisionAt 推进的重扫（同选中集）——真实 runScan 不新建快照头（承重墙 e2e）", async () => {
  process.env.AKSHARE_SIDECAR_DISABLE = "1";
  const { openDb, closeDb, getDb } = await import("../src/server/db.ts");
  openDb({ file: ":memory:" });
  const db = getDb();
  try {
    const { runScan } = await import("../src/server/scan.ts");
    // meta fixture（universe 单标的）
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b1r2-scan-"));
    const metaFile = path.join(dir, "meta.json");
    fs.writeFileSync(metaFile, JSON.stringify([{ code: "SH600519", name: "贵州茅台", list_date: "2001-08-27", is_st: 0 }]));
    process.env.AKSHARE_META_FILE = metaFile;

    // K 线：金叉序列（末根 10.5）
    const end = Date.parse(`${D}T00:00:00Z`);
    const ins = db.prepare(
      `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    );
    for (let i = 0; i < 21; i++) {
      const d = new Date(Date.parse(`${D}T00:00:00Z`) - (20 - i) * 86400000).toISOString().slice(0, 10);
      const close = i < 20 ? 10 : 10.5;
      ins.run("SH600519", d, close, close, close * 0.995, close, 10000, "test", "2026-01-01T00:00:00Z");
    }
    // 修订链：当日可见行（decisionAt1 内可见）
    addRevision(db, {
      eventAt: D,
      ingestedAt: "2026-12-18T09:00:00+08:00",
      payload: { open: 10.5, high: 10.5, low: 9.95, close: 10.5, volume: 10000 },
    });

    // 第一次扫描（decisionAt=T1）→ 建头
    const s1 = runScan({ date: D, log: false });
    assert.ok(s1.signals >= 1, "基线出信号");
    const heads1 = headsOf(db, "scan");
    assert.equal(heads1, 1, "首扫建 1 头");

    // 第二次扫描：decisionAt 推进（runScan 内部 now 必然晚于首扫）→ store 层幂等查头
    // 按 decision_at miss（首头 decision_at=首扫时刻）→ 只有 scan 层复用判定（选中集比对）
    // 能命中 → heads 恒 1。QA 实证：scan 层比对被破坏时此形态重复建头 1→2。
    const s2 = runScan({ date: D, log: false });
    assert.ok(s2.signals >= 1, "重扫仍出信号");
    const heads2 = headsOf(db, "scan");
    assert.equal(heads2, heads1, `decisionAt 推进重扫（选中集未变）→ 复用同快照，不建新头（QA 11.4 承重墙）：${heads1}→${heads2}`);
    const jobs = db.prepare(`SELECT COUNT(DISTINCT snapshot_id) AS n FROM job WHERE snapshot_id LIKE 'snap-%'`).get() as { n: number };
    assert.equal(jobs.n, 1, "两轮 job 引用同一快照（不漂移）");
  } finally {
    delete process.env.AKSHARE_META_FILE;
    closeDb();
  }
});

/** R1-R4 共用幂等断言（独立函数避免 hoisting 顺序问题） */
function assertIdempotentRides(
  db: Database.Database,
  universe: string,
  s1: { snapshotId: string },
  s2: { snapshotId: string },
  s3: { snapshotId: string },
  n0: number,
): void {
  assert.equal(s2.snapshotId, s1.snapshotId, "同输入二次冻结 → 同 snapshotId（契约 07）");
  assert.equal(s3.snapshotId, s1.snapshotId, "同输入三次冻结 → 同 snapshotId");
  const n = headsOf(db, universe);
  assert.equal(n, n0, `同输入三次冻结快照头恒 ${n0}（QA 实测 1→2→3 → B1 残留）：实得 ${n}`);
}
