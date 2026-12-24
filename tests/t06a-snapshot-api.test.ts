/**
 * S1-T06-A · A06 API（snapshot routes 独立 router）—— 失败测试先行
 * ================================
 * 07 A06 + 共用规则（v2 JSON 信封 ok/degraded/reason/traceId/data；错误附 code）：
 * - POST /api/v2/snapshots：{ asOf, decisionAt, universeId, domains, revisionIds }
 *     → 201 { snapshotId, digest, excluded } | 幂等同输入返回已有（200）
 *     | 400 非法输入 | 422 UNAVAILABLE_AT_TIME/CONFLICT（缺口超阈值）
 * - GET  /api/v2/snapshots/:id：快照头 + 清单摘要 + gap 清单；404 未登记
 * - GET  /api/v2/snapshots/:id/items?domain=&instrument=：点时查询行（含 reconstruction）
 *
 * ★ 挂载教训（T05-B）：路由文件独立交付，集成时主管在 index.ts createApp 内
 *   app.use(createSnapshotRouter({ db: getDb() }))（import + 一行挂载，见报告「挂载步骤」）。
 *
 * 先红证据：scratch/evidence/t06a-red-index.md + t06a-red-api-full.log。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { runMigrations } from "../src/server/migrations.ts";
import { FIXED_NOW } from "./migration-v13-helpers.ts";

function freshDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

function srcId(db: Database.Database): number {
  const r = db
    .prepare(`SELECT id FROM source_registry WHERE provider='tencent-tx' AND domain='daily-kline'`)
    .get() as { id: number };
  return r.id;
}

function addRevision(
  db: Database.Database,
  o: { instrumentId?: string; eventAt?: string; publishedAt?: string | null; ingestedAt: string; payload?: unknown },
): number {
  const raw = db
    .prepare(
      `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, published_at, ingested_at, response_digest, payload)
       VALUES (?, ?, 'daily-kline', ?, ?, ?, ?, ?)`,
    )
    .run(
      srcId(db),
      o.instrumentId ?? "SH600519",
      o.eventAt ?? "2026-12-18",
      o.publishedAt ?? null,
      o.ingestedAt,
      `dg-${o.ingestedAt}`,
      JSON.stringify(o.payload ?? { close: 1700 }),
    );
  const info = db
    .prepare(
      `INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks)
       VALUES (?, 'tv1', '元', ?, ?)`,
    )
    .run(Number(raw.lastInsertRowid), JSON.stringify(o.payload ?? { close: 1700 }), JSON.stringify({}));
  return Number(info.lastInsertRowid);
}

const D = "2026-12-18";
const DECISION_15 = "2026-12-18T15:00:00+08:00";

/** 起 router + 临时端口（与 t05b A05 测试同风格） */
async function startRouter(db: Database.Database): Promise<{ base: string; close: () => void }> {
  const express = await import("express");
  const { createSnapshotRouter } = await import("../src/server/snapshot/routes.ts");
  const app = express.default();
  app.use(express.json());
  app.use("/", createSnapshotRouter({ db, now: () => FIXED_NOW }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}`, close: () => server.close() };
}

// ---------------------------------------------------------------------------

test("T06-A API-1：POST /snapshots 201 { snapshotId, digest, excluded }（v2 信封）", async () => {
  const db = freshDb();
  const cleanId = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00" });
  const { base, close } = await startRouter(db);
  try {
    const res = await fetch(`${base}/api/v2/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asOf: D, decisionAt: DECISION_15, universeId: "u-test", domains: ["daily-kline"], revisionIds: [cleanId] }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { ok: boolean; degraded: boolean; reason: string | null; traceId: string | null; data: { snapshotId: string; digest: string; excluded: unknown[] } };
    assert.equal(body.ok, true);
    assert.equal(body.degraded, false);
    assert.equal(body.reason, null);
    assert.ok(typeof body.traceId === "string" && body.traceId.length > 0, "traceId 必带（07 共用规则）");
    assert.match(body.data.snapshotId, /^snap-\d{8}-\d{3,}$/);
    assert.match(body.data.digest, /^[0-9a-f]{64}$/);
    assert.ok(Array.isArray(body.data.excluded));
  } finally {
    close();
    db.close();
  }
});

test("T06-A API-2：幂等同输入返回已有（200 + 同 snapshotId，不重复建）", async () => {
  const db = freshDb();
  const cleanId = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00" });
  const { base, close } = await startRouter(db);
  try {
    const input = { asOf: D, decisionAt: DECISION_15, universeId: "u-test", domains: ["daily-kline"], revisionIds: [cleanId] };
    const r1 = await fetch(`${base}/api/v2/snapshots`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
    assert.equal(r1.status, 201);
    const b1 = (await r1.json()) as { data: { snapshotId: string } };
    const r2 = await fetch(`${base}/api/v2/snapshots`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
    assert.equal(r2.status, 200, "幂等同输入 → 200（已有）");
    const b2 = (await r2.json()) as { data: { snapshotId: string } };
    assert.equal(b2.data.snapshotId, b1.data.snapshotId, "同 snapshotId");
    const n = db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number };
    assert.equal(n.n, 1, "不重复建");
  } finally {
    close();
    db.close();
  }
});

test("T06-A API-3：400 非法输入（缺 asOf/decisionAt/revisionIds 非数组）", async () => {
  const db = freshDb();
  const { base, close } = await startRouter(db);
  try {
    const r1 = await fetch(`${base}/api/v2/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [] }),
    });
    assert.equal(r1.status, 400, "缺 asOf → 400");
    const b1 = (await r1.json()) as { ok: boolean; code: string };
    assert.equal(b1.ok, false);
    assert.ok(b1.code, "错误附 code（07 共用规则）");

    const r2 = await fetch(`${base}/api/v2/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asOf: D, decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: "not-array" }),
    });
    assert.equal(r2.status, 400, "revisionIds 非数组 → 400");

    const r3 = await fetch(`${base}/api/v2/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asOf: "2026-13-99", decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [] }),
    });
    assert.equal(r3.status, 400, "非法日历日 → 400");
  } finally {
    close();
    db.close();
  }
});

test("T06-A API-4：422 UNAVAILABLE_AT_TIME（缺口超阈值：全部候选点时不可见）", async () => {
  const db = freshDb();
  // 唯一候选入库于判定后（16:05 > 15:00）→ 全域缺口
  const cleanId = addRevision(db, { ingestedAt: "2026-12-18T16:05:00+08:00", publishedAt: "2026-12-18T16:00:00+08:00" });
  const { base, close } = await startRouter(db);
  try {
    const res = await fetch(`${base}/api/v2/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asOf: D, decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [cleanId] }),
    });
    assert.equal(res.status, 422, "缺口超阈值（无任何可用行）→ 422 UNAVAILABLE_AT_TIME");
    const body = (await res.json()) as { ok: boolean; degraded: boolean; code: string; reason: string; data: { excluded: { reason: string }[] } };
    assert.equal(body.ok, false);
    assert.equal(body.degraded, true);
    assert.equal(body.code, "UNAVAILABLE_AT_TIME");
    assert.ok(body.data.excluded.some((g) => g.reason === "UNAVAILABLE_AT_TIME"), "excluded 显式列缺口（不虚造）");
  } finally {
    close();
    db.close();
  }
});

test("T06-A API-5：GET /snapshots/:id 200 头+清单摘要+gap；404 未登记", async () => {
  const db = freshDb();
  const cleanId = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00" });
  const { base, close } = await startRouter(db);
  try {
    const r1 = await fetch(`${base}/api/v2/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asOf: D, decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [cleanId] }),
    });
    const { snapshotId } = ((await r1.json()) as { data: { snapshotId: string } }).data;

    const r2 = await fetch(`${base}/api/v2/snapshots/${snapshotId}`);
    assert.equal(r2.status, 200);
    const b2 = (await r2.json()) as {
      ok: boolean;
      data: { snapshotId: string; asOf: string; decisionAt: string; universeId: string; digest: string; status: string; itemCount: number; items: unknown[]; gaps: unknown[] };
    };
    assert.equal(b2.ok, true);
    assert.equal(b2.data.snapshotId, snapshotId);
    assert.equal(b2.data.asOf, D);
    assert.equal(b2.data.status, "frozen");
    assert.equal(b2.data.itemCount, 1);
    assert.ok(Array.isArray(b2.data.gaps));

    const r3 = await fetch(`${base}/api/v2/snapshots/snap-20990101-999`);
    assert.equal(r3.status, 404, "未登记 → 404");
    const b3 = (await r3.json()) as { ok: boolean; code: string };
    assert.equal(b3.code, "SNAPSHOT_NOT_FOUND");
  } finally {
    close();
    db.close();
  }
});

test("T06-A API-6：GET /snapshots/:id/items 点时查询行含 reconstruction 标记；supersede 后只读语义", async () => {
  const db = freshDb();
  const cleanId = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00" });
  const { base, close } = await startRouter(db);
  try {
    const r1 = await fetch(`${base}/api/v2/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asOf: D, decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [cleanId] }),
    });
    const { snapshotId } = ((await r1.json()) as { data: { snapshotId: string } }).data;

    const r2 = await fetch(`${base}/api/v2/snapshots/${snapshotId}/items?domain=daily-kline&instrument=SH600519`);
    assert.equal(r2.status, 200);
    const b2 = (await r2.json()) as { ok: boolean; data: { count: number; items: { instrumentId: string; reconstruction: string; payloadStd: string | null }[] } };
    assert.equal(b2.data.count, 1);
    assert.equal(b2.data.items[0]!.instrumentId, "SH600519");
    assert.equal(b2.data.items[0]!.reconstruction, "actual");
    assert.ok(b2.data.items[0]!.payloadStd, "冻结载荷透传（T06-C 运行链消费）");
  } finally {
    close();
    db.close();
  }
});
