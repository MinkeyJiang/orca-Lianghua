/**
 * S1-T12 · A12 API（observation routes 独立 router）—— 失败测试先行
 * ================================
 * 07 A12 + 共用规则（v2 JSON 信封 ok/degraded/reason/traceId/data；错误附 code）：
 * - GET  /api/v2/observations?status=&instrument=   → 列表+状态过滤
 * - POST /api/v2/observations                        → 201 创建；重复条件返回原记录（200）
 * - PATCH /api/v2/observations/:id                   → 更新/归档；过期只读（409 EXPIRED_READ_ONLY）
 * - PATCH /api/v2/preferences                        → 密度等偏好持久化
 * - 非法条件 400（INVALID_CONDITION）；watchlist 零触碰；scan_results/scan_jobs 零写入
 *
 * ★ 挂载步骤（本批不挂 index.ts；批2 随 T11 由主管执行，见报告「挂载步骤」）：
 *   import { createObservationRouter } from "./observation/routes.js";
 *   app.use(createObservationRouter({ db: getDb() }));
 *
 * 先红证据：scratch/evidence/t12-red-index.md + t12-red-api-full.log。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { runMigrations } from "../src/server/migrations.ts";
import { FIXED_NOW } from "./migration-v14-helpers.ts";

const NOW = FIXED_NOW;
const OK_CONDITION = { kind: "price_above", value: 1700 };

function freshDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

async function startRouter(db: Database.Database): Promise<{ base: string; close: () => void }> {
  const express = await import("express");
  const { createObservationRouter } = await import("../src/server/observation/routes.ts");
  const app = express.default();
  app.use(express.json());
  app.use("/", createObservationRouter({ db, now: () => NOW }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}`, close: () => server.close() };
}

// ---------------------------------------------------------------------------

test("T12 API-1：POST /observations 201（v2 信封；watchlist 零触碰）", async () => {
  const db = freshDb();
  const { base, close } = await startRouter(db);
  try {
    const res = await fetch(`${base}/api/v2/observations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: null, note: "观察一下" }),
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      ok: boolean; degraded: boolean; reason: string | null; traceId: string | null;
      data: { id: number; instrumentId: string; status: string; condition: unknown; revision: number; createdAt: string };
    };
    assert.equal(body.ok, true);
    assert.equal(body.degraded, false);
    assert.equal(body.reason, null);
    assert.ok(typeof body.traceId === "string" && body.traceId.length > 0, "traceId 必带（07 共用规则）");
    assert.ok(body.data.id > 0);
    assert.equal(body.data.instrumentId, "SH600519");
    assert.equal(body.data.status, "active");
    assert.equal(body.data.revision, 0);
    assert.deepEqual(body.data.condition, OK_CONDITION);

    // C12：观察创建零 watchlist 写入
    const watch = db.prepare(`SELECT COUNT(*) AS n FROM watchlist`).get() as { n: number };
    assert.equal(watch.n, 0, "创建观察不得写 watchlist 表");
  } finally {
    close();
    db.close();
  }
});

test("T12 API-2：重复条件返回原记录（201 后同条件再 POST → 200 同 id 不重复建）", async () => {
  const db = freshDb();
  const { base, close } = await startRouter(db);
  try {
    const input = { instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: null, note: null };
    const r1 = await fetch(`${base}/api/v2/observations`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
    assert.equal(r1.status, 201);
    const b1 = (await r1.json()) as { data: { id: number } };

    // 键序不同语义相同 → 仍命中原记录
    const r2 = await fetch(`${base}/api/v2/observations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: null, expiresAt: null, sourceRef: null, condition: { value: 1700, kind: "price_above" }, instrumentId: "SH600519" }),
    });
    assert.equal(r2.status, 200, "重复条件 → 200（已有）");
    const b2 = (await r2.json()) as { data: { id: number } };
    assert.equal(b2.data.id, b1.data.id, "同 id（返回原记录）");
    const n = db.prepare(`SELECT COUNT(*) AS n FROM observation`).get() as { n: number };
    assert.equal(n.n, 1, "不重复建");
  } finally {
    close();
    db.close();
  }
});

test("T12 API-3：非法条件 400（INVALID_CONDITION：未知 kind/缺参数/坏类型/非法代码）", async () => {
  const db = freshDb();
  const { base, close } = await startRouter(db);
  try {
    const post = (body: unknown) =>
      fetch(`${base}/api/v2/observations`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    const r1 = await post({ instrumentId: "SH600519", condition: { kind: "moon_phase" } });
    assert.equal(r1.status, 400, "未知 kind → 400");
    const b1 = (await r1.json()) as { ok: boolean; code: string; data: { kind: string } };
    assert.equal(b1.ok, false);
    assert.equal(b1.code, "INVALID_CONDITION");

    const r2 = await post({ instrumentId: "SH600519", condition: { kind: "price_above" } });
    assert.equal(r2.status, 400, "缺参数 → 400");

    const r3 = await post({ instrumentId: "SH600519", condition: { kind: "price_above", value: "很贵" } });
    assert.equal(r3.status, 400, "参数类型错 → 400");

    const r4 = await post({ instrumentId: "不是代码", condition: OK_CONDITION });
    assert.equal(r4.status, 400, "非法代码 → 400");

    const r5 = await post({ instrumentId: "SH600519", condition: "涨了提醒我" });
    assert.equal(r5.status, 400, "条件非对象 → 400");

    const n = db.prepare(`SELECT COUNT(*) AS n FROM observation`).get() as { n: number };
    assert.equal(n.n, 0, "非法输入零落库");
  } finally {
    close();
    db.close();
  }
});

test("T12 API-4：GET /observations 列表+状态过滤+标的过滤；404 语义在 PATCH 面", async () => {
  const db = freshDb();
  const { base, close } = await startRouter(db);
  try {
    const post = (body: unknown) =>
      fetch(`${base}/api/v2/observations`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const r1 = await post({ instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: null, note: null });
    const { id } = ((await r1.json()) as { data: { id: number } }).data;
    await post({ instrumentId: "SZ000651", condition: OK_CONDITION, sourceRef: null, expiresAt: null, note: null });

    const all = await fetch(`${base}/api/v2/observations`);
    assert.equal(all.status, 200);
    const allBody = (await all.json()) as { ok: boolean; data: { count: number; observations: { id: number }[] } };
    assert.equal(allBody.data.count, 2);

    const byInstrument = await fetch(`${base}/api/v2/observations?instrument=SH600519`);
    const byInstrumentBody = (await byInstrument.json()) as { ok: boolean; data: { count: number } };
    assert.equal(byInstrumentBody.data.count, 1, "instrument 过滤");

    // 归档后 active 过滤只剩另一条
    await fetch(`${base}/api/v2/observations/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "archive" }),
    });
    const active = await fetch(`${base}/api/v2/observations?status=active`);
    const activeBody = (await active.json()) as { data: { count: number; observations: { id: number }[] } };
    assert.equal(activeBody.data.count, 1, "状态过滤 active");
    const archived = await fetch(`${base}/api/v2/observations?status=archived`);
    const archivedBody = (await archived.json()) as { data: { count: number } };
    assert.equal(archivedBody.data.count, 1, "状态过滤 archived");

    const badStatus = await fetch(`${base}/api/v2/observations?status=nope`);
    assert.equal(badStatus.status, 400, "非法状态过滤 → 400");
  } finally {
    close();
    db.close();
  }
});

test("T12 API-5：PATCH /observations/:id 更新与归档；404 未登记；过期只读 409", async () => {
  const db = freshDb();
  const { base, close } = await startRouter(db);
  try {
    const post = (body: unknown) =>
      fetch(`${base}/api/v2/observations`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const rLive = await post({ instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: "2026-12-23T00:00:00+08:00", note: null });
    const liveId = ((await rLive.json()) as { data: { id: number } }).data.id;
    const rExpired = await post({
      instrumentId: "SZ000651",
      condition: { kind: "price_below", value: 40 },
      sourceRef: null,
      expiresAt: "2026-12-21T00:00:00+08:00",
      note: null,
    });
    const expiredId = ((await rExpired.json()) as { data: { id: number } }).data.id;

    // 更新 note → revision 0→1
    const upd = await fetch(`${base}/api/v2/observations/${liveId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "复核中" }),
    });
    assert.equal(upd.status, 200);
    const updBody = (await upd.json()) as { ok: boolean; data: { note: string; revision: number; updatedAt: string } };
    assert.equal(updBody.data.note, "复核中");
    assert.equal(updBody.data.revision, 1, "PATCH 一次 revision +1");

    // 过期只读：过期条件 PATCH 拒绝（409 EXPIRED_READ_ONLY）
    const patchExpired = await fetch(`${base}/api/v2/observations/${expiredId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "迟到的修改" }),
    });
    assert.equal(patchExpired.status, 409, "过期条件 PATCH 拒绝（07 A12：过期只读）");
    const expiredBody = (await patchExpired.json()) as { ok: boolean; code: string };
    assert.equal(expiredBody.code, "EXPIRED_READ_ONLY");
    // 且零写入：note 未变
    const row = db.prepare(`SELECT review_note AS note, revision FROM observation WHERE id = ?`).get(expiredId) as { note: string | null; revision: number };
    assert.equal(row.revision, 0, "过期 PATCH 零写入");

    // 归档动作（未过期观察）
    const arch = await fetch(`${base}/api/v2/observations/${liveId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "archive" }),
    });
    assert.equal(arch.status, 200);
    const archBody = (await arch.json()) as { data: { status: string } };
    assert.equal(archBody.data.status, "archived");

    // 404 未登记
    const missing = await fetch(`${base}/api/v2/observations/99999`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ note: "x" }) });
    assert.equal(missing.status, 404);
    const missingBody = (await missing.json()) as { code: string };
    assert.equal(missingBody.code, "OBSERVATION_NOT_FOUND");

    // 空 PATCH（无 note 无 action）→ 400
    const empty = await fetch(`${base}/api/v2/observations/${liveId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
    assert.equal(empty.status, 400);
  } finally {
    close();
    db.close();
  }
});

test("T12 API-6：PATCH /preferences 密度等偏好持久化（GET 可读回；非法键 400）", async () => {
  const db = freshDb();
  const { base, close } = await startRouter(db);
  try {
    const patch = (body: unknown) =>
      fetch(`${base}/api/v2/preferences`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    const r1 = await patch({ density: "comfortable" });
    assert.equal(r1.status, 200, "密度偏好持久化");
    const b1 = (await r1.json()) as { ok: boolean; data: { preferences: { density: string } } };
    assert.equal(b1.data.preferences.density, "comfortable");

    // 再改 → 覆盖同一行（幂等 upsert，不新增行）
    const r2 = await patch({ density: "compact" });
    assert.equal(r2.status, 200);
    const rows = db.prepare(`SELECT pref_value FROM preferences WHERE pref_key='density'`).all() as { pref_value: string }[];
    assert.equal(rows.length, 1, "同键覆盖不重复建行");
    assert.equal(JSON.parse(rows[0]!.pref_value), "compact");

    // 多键一次 PATCH
    const r3 = await patch({ density: "cozy", defaultExpiryDays: 30 });
    assert.equal(r3.status, 200);
    const b3 = (await r3.json()) as { data: { preferences: Record<string, unknown> } };
    assert.equal(b3.data.preferences.density, "cozy", "本次传入键被更新");
    assert.equal(b3.data.preferences.defaultExpiryDays, 30);
    assert.ok("density" in b3.data.preferences, "既有键仍在（局部更新不清空）");

    // GET 回读（若实现 GET）——偏好可持久化读回（GET 反映最近一次 PATCH 后的 cozy）
    const g = await fetch(`${base}/api/v2/preferences`);
    assert.equal(g.status, 200);
    const gb = (await g.json()) as { data: { preferences: Record<string, unknown> } };
    assert.equal(gb.data.preferences.density, "cozy", "GET 回读=最近写入值");
    assert.equal(gb.data.preferences.defaultExpiryDays, 30);

    // 非法键 400
    const bad = await patch({ "删除一切": true });
    assert.equal(bad.status, 400, "未知偏好键 → 400");
    const badCode = (await bad.json()) as { code: string };
    assert.equal(badCode.code, "INVALID_PREFERENCE_KEY");

    // 非法值 400
    const badVal = await patch({ density: 12345 });
    assert.equal(badVal.status, 400, "密度值域外 → 400");
  } finally {
    close();
    db.close();
  }
});

test("T12 API-7：无扫描写入（C12 硬性）：观察 CRUD 全链后 scan_results/scan_jobs 零变化", async () => {
  const db = freshDb();
  // 预置扫描面数据（模拟既有扫描结果）
  db.prepare(
    `INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES ('2026-12-18', 'ma_cross', 'SH600519', '{}', ?)`,
  ).run(NOW);
  const scanBefore = db.prepare(`SELECT id, date, strategy, code, signal_json, created_at FROM scan_results ORDER BY id`).all();

  const { base, close } = await startRouter(db);
  try {
    // 观察 CRUD 全链：创建→列表→到期复核提示→更新→归档
    const r1 = await fetch(`${base}/api/v2/observations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: "2026-12-21T00:00:00+08:00", note: null }),
    });
    assert.equal(r1.status, 201);
    const { id } = ((await r1.json()) as { data: { id: number } }).data;
    await fetch(`${base}/api/v2/observations?status=active`);
    await fetch(`${base}/api/v2/observations/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ note: "x" }) });
    await fetch(`${base}/api/v2/observations/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "archive" }) });
    // 到期复核提示查询（GET）
    const due = await fetch(`${base}/api/v2/observations/review/due`);
    assert.equal(due.status, 200);
    const dueBody = (await due.json()) as { data: { count: number } };
    assert.equal(dueBody.data.count, 1, "到期条件只出现复核提示");

    // 扫描面零变化
    const scanAfter = db.prepare(`SELECT id, date, strategy, code, signal_json, created_at FROM scan_results ORDER BY id`).all();
    assert.deepEqual(scanAfter, scanBefore, "scan_results 逐字节零变化");

    // scan_jobs 域不存在则跳过；存在则零变化（v9 job 表 job_type='scan' 也核）
    const jobType = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN ('scan_jobs','job')`)
      .all() as { name: string }[];
    if (jobType.some((t) => t.name === "job")) {
      const n = db.prepare(`SELECT COUNT(*) AS n FROM job`).get() as { n: number };
      assert.equal(n.n, 0, "观察 CRUD 不产生任何 job 行（不触发扫描）");
    }
  } finally {
    close();
    db.close();
  }
});

test("T12 API-8：C12 共存 API 面：自选+观察同标的并存；DELETE 自选后观察仍在", async () => {
  const db = freshDb();
  // 预置自选（走既有 watchlist 表路径）
  db.prepare(`INSERT INTO watchlist (code, name, created_at) VALUES ('SH600519', '贵州茅台', ?)`).run(NOW);
  const { base, close } = await startRouter(db);
  try {
    const r1 = await fetch(`${base}/api/v2/observations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: null, note: null }),
    });
    assert.equal(r1.status, 201);
    const { id } = ((await r1.json()) as { data: { id: number } }).data;

    // 共存：两边都有
    const watch = db.prepare(`SELECT COUNT(*) AS n FROM watchlist WHERE code='SH600519'`).get() as { n: number };
    assert.equal(watch.n, 1, "自选仍在");

    // 移出自选（直接 DELETE，观察模块不介入）
    db.prepare(`DELETE FROM watchlist WHERE code='SH600519'`).run();
    const after = db.prepare(`SELECT COUNT(*) AS n FROM watchlist`).get() as { n: number };
    assert.equal(after.n, 0, "自选已移出");

    // 观察保留且可读
    const list = await fetch(`${base}/api/v2/observations?instrument=SH600519`);
    const listBody = (await list.json()) as { data: { count: number; observations: { id: number; status: string }[] } };
    assert.equal(listBody.data.count, 1, "移出自选后观察保留");
    assert.equal(listBody.data.observations[0]!.id, id);
    assert.equal(listBody.data.observations[0]!.status, "active");
  } finally {
    close();
    db.close();
  }
});
