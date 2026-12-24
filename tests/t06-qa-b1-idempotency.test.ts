/**
 * S1-T06 QA-B1 修复 · 快照同输入幂等（多修订版）—— 失败测试先行
 * ================================
 * QA 终验 B1（阻塞）复现用例：A06 快照「同输入幂等」（契约 07）在同标的 ≥2 个点时可见
 * 修订的输入下失效——幂等比对拿「存储选中修订集」（每标的仅 1 行）对「输入全部可见修订集」
 * 比，多版修订时恒不等 → 幂等永不命中。QA 实测：同 body 二次 POST /api/v2/snapshots
 * → 201/201、快照数 3→4（契约应 200 同 id、计数不增）；HTTP 客户端超时重试即触发。
 *
 * 修复要求（任务书）：
 * 1) 幂等/复用比对两侧统一为「按主选择规则选中的修订集」（pointInTimeQuery 选择语义：
 *    同标的取 ingested 最新一行；同刻取 cleanId 最大）——store.ts 与 scan.ts 两处同修；
 * 2) 本文件 = 多修订幂等用例（IDEM-1 单修订 / IDEM-2 不同标的都拦不住的覆盖空洞）；
 * 3) 语义边界（修复不得引入的回归）：
 *    - 同输入（修订集未变）→ 复用（200 同 id，快照计数不增）；
 *    - 新修订到达（ingested 更晚、将成为新选中）→ 新快照（C06-1：D 后修订只进新快照）；
 *    - 隔离修订成为选中 → UNAVAILABLE_AT_TIME gap（不可用语义不因幂等修复而放行）。
 *
 * 先红证据：scratch/evidence/t06-qa-b1-red.log。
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

const D = "2026-12-18";
const DECISION_15 = "2026-12-18T15:00:00+08:00";

/** 部署态 createSnapshotRouter（独立 express 实例，hermetic） */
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
): Promise<{ status: number; body: { ok: boolean; data?: { snapshotId: string; digest: string }; code?: string } }> {
  const res = await fetch(`${base}/api/v2/snapshots`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as never };
}

// ---------------------------------------------------------------------------
// B1 API 层复现（QA 实测路径）：同标的 ≥2 可见修订，同 body 二次 POST
// ---------------------------------------------------------------------------

test("QA-B1 API：同标的 2 个可见修订——同 body 二次 POST → 200 同 id、快照计数不增（非 201/201+1）", async () => {
  const db = freshDb();
  // 同标的同事件日两个可见修订：09:00 首版、10:00 更正版（均 ≤ decisionAt 15:00 → 都可见）
  const v1 = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00", payload: { close: 1700 } });
  const v2 = addRevision(db, { ingestedAt: "2026-12-18T10:00:00+08:00", payload: { close: 1705 } });
  const app = appWithRouter(db);
  const { server, base } = await listen(app);
  try {
    const body = {
      asOf: D,
      decisionAt: DECISION_15,
      universeId: "u-qa-b1",
      domains: ["daily-kline"],
      revisionIds: [v1.cleanId, v2.cleanId],
    };
    const r1 = await postSnapshots(base, body);
    assert.equal(r1.status, 201, "首建 201");
    const n1 = (db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number }).n;

    // 同 body 二次 POST（HTTP 客户端超时重试即触发）
    const r2 = await postSnapshots(base, body);
    assert.equal(r2.status, 200, `同输入幂等应 200（QA 实测 201 → B1）：实得 ${r2.status}`);
    assert.equal(r2.body.data?.snapshotId, r1.body.data?.snapshotId, "幂等返回同 snapshotId");
    const n2 = (db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number }).n;
    assert.equal(n2, n1, `快照计数不得增长（QA 实测 3→4 → B1）：${n1}→${n2}`);

    // 第三次（再重试）仍幂等
    const r3 = await postSnapshots(base, body);
    assert.equal(r3.status, 200);
    assert.equal(r3.body.data?.snapshotId, r1.body.data?.snapshotId);
    const n3 = (db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number }).n;
    assert.equal(n3, n1, "第三次重试仍不增");

    // 选中语义：清单引用选中修订（ingested 最新的 v2），不是全集
    const items = pointInTimeQuery({ snapshotId: r1.body.data!.snapshotId, db, domain: "daily-kline" });
    assert.equal(items.length, 1, "同标的一行（主选择规则）");
    assert.equal(items[0]!.cleanRevisionId, v2.cleanId, "选中 ingested 最新修订");
  } finally {
    server.close();
    db.close();
  }
});

// ---------------------------------------------------------------------------
// B1 store 层：多修订同输入幂等（IDEM-1/2 覆盖空洞补齐）
// ---------------------------------------------------------------------------

test("QA-B1 store：同标的 2 可见修订——freezeSnapshot 同输入两次 → 同 snapshotId、snapshot 计数不增", () => {
  const db = freshDb();
  const v1 = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00" });
  const v2 = addRevision(db, { ingestedAt: "2026-12-18T10:00:00+08:00", payload: { close: 1710 } });
  const input = {
    asOf: D,
    decisionAt: DECISION_15,
    universeId: "u-store",
    domains: ["daily-kline"],
    revisionIds: [v1.cleanId, v2.cleanId],
    db,
  };
  const s1 = freezeSnapshot(input);
  const s2 = freezeSnapshot(input);
  assert.equal(s2.snapshotId, s1.snapshotId, "多修订同输入幂等：返回已有 snapshotId");
  assert.equal(s2.digest, s1.digest, "digest 一致");
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number }).n;
  assert.equal(n, 1, `snapshot 计数不增（多修订下幂等命中）：实得 ${n}`);
  db.close();
});

test("QA-B1 store：选中集比对语义——输入全集扩展为「含已被选中者淘汰的旧版」仍幂等（选中未变）", () => {
  const db = freshDb();
  const v1 = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00" });
  const v2 = addRevision(db, { ingestedAt: "2026-12-18T10:00:00+08:00", payload: { close: 1710 } });
  const s1 = freezeSnapshot({ asOf: D, decisionAt: DECISION_15, universeId: "u-sup", domains: ["daily-kline"], revisionIds: [v2.cleanId], db });
  // 第二次输入把 v1 也放进候选（修订链全集口径），但选中仍是 v2（v1 更旧被淘汰）→ 幂等复用
  const s2 = freezeSnapshot({ asOf: D, decisionAt: DECISION_15, universeId: "u-sup", domains: ["daily-kline"], revisionIds: [v1.cleanId, v2.cleanId], db });
  assert.equal(s2.snapshotId, s1.snapshotId, "候选扩展但选中集未变 → 幂等复用（selected-set 语义）");
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number }).n;
  assert.equal(n, 1, "不重复建");
  db.close();
});

test("QA-B1 store：新修订到达改变选中 → 新快照（幂等修复不得吞掉 C06-1）", () => {
  const db = freshDb();
  const v1 = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00" });
  const s1 = freezeSnapshot({ asOf: D, decisionAt: DECISION_15, universeId: "u-new", domains: ["daily-kline"], revisionIds: [v1.cleanId], db });
  // 新修订（ingested 更晚、可见、将成为新选中）→ 数据面真变化 → 新快照
  const v2 = addRevision(db, { ingestedAt: "2026-12-18T11:00:00+08:00", payload: { close: 1720 } });
  const s2 = freezeSnapshot({ asOf: D, decisionAt: DECISION_15, universeId: "u-new", domains: ["daily-kline"], revisionIds: [v1.cleanId, v2.cleanId], db });
  assert.notEqual(s2.snapshotId, s1.snapshotId, "选中集变化 → 新快照（C06-1 语义保持）");
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number }).n;
  assert.equal(n, 2, "两次冻结两行");
  db.close();
});

test("QA-B1 store：隔离修订成为选中 → UNAVAILABLE_AT_TIME gap（幂等修复不虚造可用）", () => {
  const db = freshDb();
  const v1 = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00" });
  const vIso = addRevision(db, { ingestedAt: "2026-12-18T10:00:00+08:00", payload: { close: 1730 }, isolated: true });
  const input = {
    asOf: D,
    decisionAt: DECISION_15,
    universeId: "u-iso",
    domains: ["daily-kline"],
    revisionIds: [v1.cleanId, vIso.cleanId],
    db,
  };
  const s1 = freezeSnapshot(input);
  const items = pointInTimeQuery({ snapshotId: s1.snapshotId, db, domain: "daily-kline" });
  assert.equal(items.length, 0, "选中=隔离修订 → 清单零行（不虚造）");
  assert.ok(
    s1.excluded.some((g) => g.reason === "UNAVAILABLE_AT_TIME"),
    "隔离选中 → UNAVAILABLE_AT_TIME gap",
  );
  // 幂等：同输入重跑复用（不重复建）
  const s2 = freezeSnapshot(input);
  assert.equal(s2.snapshotId, s1.snapshotId, "gap 情形同输入仍幂等");
  const n = (db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number }).n;
  assert.equal(n, 1, "计数不增");
  db.close();
});

// ---------------------------------------------------------------------------
// B1 scan 链：freezeSnapshotForScan 复用判定同型修复（修订链正常演进不新建快照头）
// ---------------------------------------------------------------------------

test("QA-B1 scan：同标的 2 可见修订（修订链演进）——freezeSnapshotForScan 同输入重试复用同快照", async () => {
  const { freezeSnapshotForScan } = await import("../src/server/scan.ts");
  const db = freshDb();
  const v1 = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00" });
  const v2 = addRevision(db, { ingestedAt: "2026-12-18T10:00:00+08:00", payload: { close: 1710 } });
  const all = [v1.cleanId, v2.cleanId];
  const decisionAt = "2026-12-18T15:00:00+08:00";
  const s1 = freezeSnapshotForScan(db, D, decisionAt, all);
  assert.ok(s1, "首冻应成功");
  const n1 = (db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number }).n;
  // 同输入重试（同 runKey 重试路径）：修订链未变 → 复用同快照（不新建头）
  const s2 = freezeSnapshotForScan(db, D, decisionAt, all);
  assert.ok(s2);
  assert.equal(s2!.snapshotId, s1!.snapshotId, "scan 复用判定：同输入同快照");
  const n2 = (db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number }).n;
  assert.equal(n2, n1, `scan 快照头计数不增：${n1}→${n2}`);
  // 修订链演进（新修订到达改变选中）→ 新快照
  const v3 = addRevision(db, { ingestedAt: "2026-12-18T11:00:00+08:00", payload: { close: 1720 } });
  const s3 = freezeSnapshotForScan(db, D, decisionAt, [...all, v3.cleanId]);
  assert.ok(s3);
  assert.notEqual(s3!.snapshotId, s1!.snapshotId, "修订链演进改变选中 → 新快照");
  const n3 = (db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number }).n;
  assert.equal(n3, n1 + 1, "演进后恰一新建");
  db.close();
});
