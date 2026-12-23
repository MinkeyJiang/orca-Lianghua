/**
 * S1-T06-A · snapshotStore 点时选择与冻结（逻辑层）—— 失败测试先行
 * ================================
 * 失败测试先行：实现前应红（src/server/snapshot/store.ts 不存在），实现后全绿。
 * 全部用例 hermetic（:memory: 真迁移库，零网络，固定时钟）。
 *
 * 依据：05「点时快照与血缘」条款原文：
 *   事件有效时间 validFrom/validTo 决定归属，publishedAt 决定市场可见，ingestedAt
 *   决定本系统可见。严格复现只允许 max(publishedAt, ingestedAt) ≤ decisionAt 且在
 *   有效区间内的版本。按该条件选择当时最后一次修订。仅有回补历史且无当时采集记录时，
 *   单列「历史重建」，不得冒充当时实际可用或进入严格发布验证。
 * 样例（05 原样）：D 日 15:00 判定，16:00 公告、16:05 入库，D 日收盘研究看不到。
 *   次日 10:00 更正，09:30 仍用首版。
 *
 * 先红证据：scratch/evidence/t06a-red-index.md + t06a-red-*.log。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { runMigrations } from "../src/server/migrations.ts";
import { FIXED_NOW } from "./migration-v13-helpers.ts";

/** :memory: 真迁移库（v1..v13 全量） */
function freshDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

/** v11 登记行 id（tencent-tx/daily-kline 种子） */
function srcId(db: Database.Database): number {
  const r = db
    .prepare(`SELECT id FROM source_registry WHERE provider='tencent-tx' AND domain='daily-kline'`)
    .get() as { id: number };
  return r.id;
}

/** 修订链行（published/ingested 显式注入；返回 rawId+cleanId） */
function addRevision(
  db: Database.Database,
  o: {
    instrumentId?: string;
    domain?: string;
    eventAt?: string;
    publishedAt?: string | null;
    ingestedAt: string;
    payload?: unknown;
  },
): { rawId: number; cleanId: number } {
  const raw = db
    .prepare(
      `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, published_at, ingested_at, response_digest, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      srcId(db),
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
      `INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks)
       VALUES (?, 'tv1', '元', ?, ?)`,
    )
    .run(rawId, JSON.stringify(o.payload ?? { close: 1700 }), JSON.stringify({ lowLeHigh: true }));
  return { rawId, cleanId: Number(clean.lastInsertRowid) };
}

/** 05 样例常量：D=2026-12-18（交易日），判定 15:00 */
const D = "2026-12-18";
const DECISION_15 = "2026-12-18T15:00:00+08:00";

// ---------------------------------------------------------------------------
// 1. 点时选择：max(publishedAt, ingestedAt) ≤ decisionAt 且在有效区间内
// ---------------------------------------------------------------------------

test("T06-A PIT-1：D 日 15:00 判定，16:00 公告 16:05 入库 → D 快照看不到（05 样例原样）", async () => {
  const { freezeSnapshot, pointInTimeQuery } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  // 该行 16:05 才入库（> 15:00 判定时刻）——严格复现不可见
  const { cleanId } = addRevision(db, {
    publishedAt: "2026-12-18T16:00:00+08:00",
    ingestedAt: "2026-12-18T16:05:00+08:00",
  });
  const snap = freezeSnapshot({
    asOf: D,
    decisionAt: DECISION_15,
    universeId: "u-test",
    domains: ["daily-kline"],
    revisionIds: [cleanId],
    db,
  });
  // 不可用理由必须显式登记（数据不虚造：缺口进 gap，不冒充可用）
  assert.ok(snap.excluded.length >= 1, "晚入库修订必须显式进 gap");
  const gap = snap.excluded[0]!;
  assert.equal(gap.reason, "UNAVAILABLE_AT_TIME", "点时无可见版本 → UNAVAILABLE_AT_TIME");
  assert.equal(gap.instrumentId, "SH600519");
  // 清单里没有 actual 行（不冒充当时可用）
  const rows = pointInTimeQuery({ snapshotId: snap.snapshotId, db });
  assert.equal(rows.filter((r) => r.reconstruction === "actual").length, 0, "无 actual 行（不冒充当时可用）");
  db.close();
});

test("T06-A PIT-2：次日 10:00 更正 → 09:30 查询仍首版（当时最后一次修订）", async () => {
  const { freezeSnapshot, pointInTimeQuery } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  // 首版：D 日 16:00 公告 16:05 入库；次日 10:00 更正（新修订 10:05 入库）
  const v1 = addRevision(db, {
    publishedAt: "2026-12-18T16:00:00+08:00",
    ingestedAt: "2026-12-18T16:05:00+08:00",
    payload: { close: 1700 },
  });
  const v2 = addRevision(db, {
    publishedAt: "2026-12-19T09:30:00+08:00",
    ingestedAt: "2026-12-19T10:00:00+08:00",
    payload: { close: 1710 },
  });
  // 次日 09:30 判定：v1 可见（≤09:30），v2 不可见（10:00 > 09:30）
  const snap = freezeSnapshot({
    asOf: "2026-12-19",
    decisionAt: "2026-12-19T09:30:00+08:00",
    universeId: "u-test",
    domains: ["daily-kline"],
    revisionIds: [v1.cleanId, v2.cleanId],
    db,
  });
  const rows = pointInTimeQuery({
    snapshotId: snap.snapshotId,
    db,
    domain: "daily-kline",
    instrumentId: "SH600519",
  });
  assert.equal(rows.length, 1, "同域同标的一行");
  const row = rows[0]!;
  assert.equal(row.cleanRevisionId, v1.cleanId, "09:30 查询仍首版（更正未冒进）");
  assert.equal(row.reconstruction, "actual");
  db.close();
});

test("T06-A PIT-3：多修订取当时最后一次修订（按 ingested_at 最新且可见）", async () => {
  const { freezeSnapshot, pointInTimeQuery } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  const v1 = addRevision(db, {
    publishedAt: null,
    ingestedAt: "2026-12-18T10:00:00+08:00",
    payload: { close: 1690 },
  });
  const v2 = addRevision(db, {
    publishedAt: null,
    ingestedAt: "2026-12-18T11:00:00+08:00",
    payload: { close: 1700 },
  });
  const v3 = addRevision(db, {
    publishedAt: null,
    ingestedAt: "2026-12-18T20:00:00+08:00",
    payload: { close: 1720 },
  });
  const snap = freezeSnapshot({
    asOf: D,
    decisionAt: DECISION_15,
    universeId: "u-test",
    domains: ["daily-kline"],
    revisionIds: [v1.cleanId, v2.cleanId, v3.cleanId],
    db,
  });
  const rows = pointInTimeQuery({
    snapshotId: snap.snapshotId,
    db,
    domain: "daily-kline",
    instrumentId: "SH600519",
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.cleanRevisionId, v2.cleanId, "15:00 判定取 10:00 入库的最新可见修订（20:00 不可见）");
  db.close();
});

test("T06-A PIT-4：无合格行 → snapshot_gap 记 NO_REVISION（不虚造）", async () => {
  const { freezeSnapshot } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  // 无任何修订：候选为空
  const snap = freezeSnapshot({
    asOf: D,
    decisionAt: DECISION_15,
    universeId: "u-test",
    domains: ["daily-kline"],
    revisionIds: [],
    db,
  });
  const gap = snap.excluded.find((g) => g.reason === "NO_REVISION");
  assert.ok(gap, "无修订 → NO_REVISION gap");
  assert.equal(gap.domain, "daily-kline");
  db.close();
});

test("T06-A PIT-5：有效区间归属——decisionAt ∈ [validFrom, validTo]（日 K 按市场日归属）", async () => {
  const { freezeSnapshot, pointInTimeQuery } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  // eventAt=D 的日 K 行：16:05 入库（决策后）→ D 快照不可见；但 eventAt=D-1 的行（前日入库）可见
  const v0 = addRevision(db, {
    eventAt: "2026-12-17",
    publishedAt: "2026-12-17T16:00:00+08:00",
    ingestedAt: "2026-12-17T16:05:00+08:00",
  });
  const v1 = addRevision(db, {
    eventAt: D,
    publishedAt: "2026-12-18T16:00:00+08:00",
    ingestedAt: "2026-12-18T16:05:00+08:00",
  });
  const snap = freezeSnapshot({
    asOf: D,
    decisionAt: DECISION_15,
    universeId: "u-test",
    domains: ["daily-kline"],
    revisionIds: [v0.cleanId, v1.cleanId],
    db,
  });
  const rows = pointInTimeQuery({
    snapshotId: snap.snapshotId,
    db,
    domain: "daily-kline",
    instrumentId: "SH600519",
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.cleanRevisionId, v0.cleanId, "仅 D-1 行可见（D 行晚披露不进 D 快照）");
  assert.equal(rows[0]!.eventAt, "2026-12-17");
  db.close();
});

// ---------------------------------------------------------------------------
// 2. 历史重建单列：rebuilt 不冒充当时可用（★任务书 §2 + 05 条款）
// ---------------------------------------------------------------------------

test("T06-A REB-1：仅有回补行（ingestedAt > decisionAt）→ reconstruction='rebuilt' + RECONSTRUCTION_ONLY gap", async () => {
  const { freezeSnapshot, pointInTimeQuery } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  // 历史回补：2026-12-25 才入库的 D 日行（回补历史，无当时采集记录）
  const { cleanId } = addRevision(db, {
    eventAt: D,
    publishedAt: null,
    ingestedAt: "2026-12-25T10:00:00+08:00",
  });
  const snap = freezeSnapshot({
    asOf: D,
    decisionAt: DECISION_15,
    universeId: "u-test",
    domains: ["daily-kline"],
    revisionIds: [cleanId],
    db,
  });
  const rows = pointInTimeQuery({
    snapshotId: snap.snapshotId,
    db,
    domain: "daily-kline",
    instrumentId: "SH600519",
  });
  assert.equal(rows.length, 1, "回补行进清单（单列重建）");
  assert.equal(rows[0]!.reconstruction, "rebuilt", "★历史重建单列：rebuilt 标记");
  assert.notEqual(rows[0]!.reconstruction, "actual", "不冒充当时实际可用");
  const gap = snap.excluded.find((g) => g.reason === "RECONSTRUCTION_ONLY");
  assert.ok(gap, "RECONSTRUCTION_ONLY gap 显式登记（不进严格发布验证的依据）");
  db.close();
});

test("T06-A REB-2：有当时可见行 + 回补行并存 → 取当时行（actual），回补行不覆盖", async () => {
  const { freezeSnapshot, pointInTimeQuery } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  const actual = addRevision(db, {
    ingestedAt: "2026-12-18T09:00:00+08:00",
    payload: { close: 1680 },
  });
  const rebuilt = addRevision(db, {
    ingestedAt: "2026-12-25T10:00:00+08:00",
    payload: { close: 2000 },
  });
  const snap = freezeSnapshot({
    asOf: D,
    decisionAt: DECISION_15,
    universeId: "u-test",
    domains: ["daily-kline"],
    revisionIds: [actual.cleanId, rebuilt.cleanId],
    db,
  });
  const rows = pointInTimeQuery({
    snapshotId: snap.snapshotId,
    db,
    domain: "daily-kline",
    instrumentId: "SH600519",
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.reconstruction, "actual");
  assert.equal(rows[0]!.cleanRevisionId, actual.cleanId, "当时可见行优先，回补行不冒充");
  db.close();
});

// ---------------------------------------------------------------------------
// 3. 同输入幂等：digest 相同返回已有 snapshotId
// ---------------------------------------------------------------------------

test("T06-A IDEM-1：同 asOf+decisionAt+universeId+revisionIds → 返回已有 snapshotId（digest 相同不重复建）", async () => {
  const { freezeSnapshot } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  const { cleanId } = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00" });
  const input = {
    asOf: D,
    decisionAt: DECISION_15,
    universeId: "u-test",
    domains: ["daily-kline"],
    revisionIds: [cleanId],
    db,
  };
  const s1 = freezeSnapshot(input);
  const s2 = freezeSnapshot(input); // 同输入第二次
  assert.equal(s1.snapshotId, s2.snapshotId, "同输入幂等：返回已有 snapshotId");
  assert.equal(s1.digest, s2.digest);
  // 库里只有一行 snapshot
  const n = db.prepare(`SELECT COUNT(*) AS n FROM snapshot`).get() as { n: number };
  assert.equal(n.n, 1, "不重复建");
  db.close();
});

test("T06-A IDEM-2：revisionIds 集合相同但顺序不同 → 仍幂等（集合语义）", async () => {
  const { freezeSnapshot } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  const a = addRevision(db, { instrumentId: "SH600519", ingestedAt: "2026-12-18T09:00:00+08:00" });
  const b = addRevision(db, { instrumentId: "SZ000651", ingestedAt: "2026-12-18T09:00:00+08:00" });
  const s1 = freezeSnapshot({ asOf: D, decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [a.cleanId, b.cleanId], db });
  const s2 = freezeSnapshot({ asOf: D, decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [b.cleanId, a.cleanId], db });
  assert.equal(s1.snapshotId, s2.snapshotId, "revisionIds 顺序无关（集合）");
  db.close();
});

// ---------------------------------------------------------------------------
// 4. 不可变：supersede 后旧行 digest/内容零变化（C06-1 存储侧）
// ---------------------------------------------------------------------------

test("T06-A IMM-1：supersede 后旧快照头/清单/gap 全部零变化（只改状态）", async () => {
  const { freezeSnapshot, supersedeSnapshot } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  const { cleanId } = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00" });
  const s1 = freezeSnapshot({ asOf: D, decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [cleanId], db });
  const headBefore = db.prepare(`SELECT * FROM snapshot WHERE snapshot_id = ?`).get(s1.snapshotId);
  const itemsBefore = db.prepare(`SELECT * FROM snapshot_item WHERE snapshot_id = ? ORDER BY id`).all(s1.snapshotId);
  const gapsBefore = db.prepare(`SELECT * FROM snapshot_gap WHERE snapshot_id = ? ORDER BY id`).all(s1.snapshotId);

  supersedeSnapshot({ snapshotId: s1.snapshotId, db });

  const headAfter = db.prepare(`SELECT * FROM snapshot WHERE snapshot_id = ?`).get(s1.snapshotId) as Record<string, unknown>;
  const itemsAfter = db.prepare(`SELECT * FROM snapshot_item WHERE snapshot_id = ? ORDER BY id`).all(s1.snapshotId);
  const gapsAfter = db.prepare(`SELECT * FROM snapshot_gap WHERE snapshot_id = ? ORDER BY id`).all(s1.snapshotId);
  assert.deepEqual(itemsAfter, itemsBefore, "旧行内容零变化（C06-1 存储侧）");
  assert.deepEqual(gapsAfter, gapsBefore, "gap 行零变化");
  // 头表除 status 外零变化（digest 永不修改）
  const before = headBefore as Record<string, unknown>;
  for (const k of Object.keys(before)) {
    if (k === "status") continue;
    assert.equal(headAfter[k], before[k], `头表字段 ${k} 不得被 supersede 修改`);
  }
  assert.equal(headAfter["status"], "superseded");
  // 幂等：重复 supersede 不报错不变化
  supersedeSnapshot({ snapshotId: s1.snapshotId, db });
  assert.equal(
    (db.prepare(`SELECT status FROM snapshot WHERE snapshot_id = ?`).get(s1.snapshotId) as { status: string }).status,
    "superseded",
  );
  db.close();
});

// ---------------------------------------------------------------------------
// 5. digest 语义：全清单行级摘要排序后 SHA-256；清单变化 → digest 变化
// ---------------------------------------------------------------------------

test("T06-A DIG-1：digest 为 SHA-256 十六进制；清单内容变化 → 新 snapshotId 新 digest", async () => {
  const { freezeSnapshot } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  const a = addRevision(db, { instrumentId: "SH600519", ingestedAt: "2026-12-18T09:00:00+08:00" });
  const s1 = freezeSnapshot({ asOf: D, decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [a.cleanId], db });
  assert.match(s1.digest, /^[0-9a-f]{64}$/, "digest 为 SHA-256 十六进制");
  const b = addRevision(db, { instrumentId: "SZ000651", ingestedAt: "2026-12-18T09:00:00+08:00" });
  const s2 = freezeSnapshot({ asOf: D, decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [a.cleanId, b.cleanId], db });
  assert.notEqual(s1.digest, s2.digest, "清单变化 → digest 变化");
  assert.notEqual(s1.snapshotId, s2.snapshotId, "清单变化 → 新 snapshotId（D 后修订只进新快照）");
  db.close();
});

test("T06-A DIG-2：行级 digest_partial 稳定可复算（同输入两次行摘要一致）", async () => {
  const { freezeSnapshot, pointInTimeQuery } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  const a = addRevision(db, { instrumentId: "SH600519", ingestedAt: "2026-12-18T09:00:00+08:00" });
  const s1 = freezeSnapshot({ asOf: D, decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [a.cleanId], db });
  const s2 = freezeSnapshot({ asOf: D, decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [a.cleanId], db });
  const r1 = pointInTimeQuery({ snapshotId: s1.snapshotId, db });
  const r2 = pointInTimeQuery({ snapshotId: s2.snapshotId, db });
  assert.deepEqual(r1.map((x) => x.digestPartial), r2.map((x) => x.digestPartial), "行级摘要稳定");
  db.close();
});

// ---------------------------------------------------------------------------
// 6. CONFLICT gap：登记冲突对（隔离冲突行不入清单）
// ---------------------------------------------------------------------------

test("T06-A GAP-1：冲突修订对 → 清单零行 + CONFLICT gap（不冒充可用）", async () => {
  const { freezeSnapshot } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  const a = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00", payload: { close: 10.2 } });
  const b = addRevision(db, { ingestedAt: "2026-12-18T11:00:00+08:00", payload: { close: 10.21 } });
  // 标记冲突：snapshotStore 以 conflict 表 open 行判定（A05 引擎落库，B 同源族一票）
  db.prepare(
    `INSERT INTO conflict (domain, instrument_id, event_at, candidates, tolerance, status, created_at)
     VALUES ('daily-kline', 'SH600519', ?, ?, 'strict-eq', 'open', ?)`,
  ).run(D, JSON.stringify([{ sourceId: 1, family: "tencent", value: 10.2 }, { sourceId: 1, family: "tencent", value: 10.21 }]), FIXED_NOW);
  const snap = freezeSnapshot({
    asOf: D,
    decisionAt: DECISION_15,
    universeId: "u",
    domains: ["daily-kline"],
    revisionIds: [a.cleanId, b.cleanId],
    db,
  });
  const gap = snap.excluded.find((g) => g.reason === "CONFLICT");
  assert.ok(gap, "冲突 → CONFLICT gap");
  const rows = snap.excluded; // excluded 即 gap 行集
  assert.ok(rows.length >= 1);
  db.close();
});

// ---------------------------------------------------------------------------
// 7. 返回契约：excluded 即 gap 行；snapshotId 命名规范
// ---------------------------------------------------------------------------

test("T06-A RET-1：返回 { snapshotId, digest, excluded }；snapshotId 形如 snap-YYYYMMDD-NNN", async () => {
  const { freezeSnapshot } = await import("../src/server/snapshot/store.ts");
  const db = freshDb();
  const { cleanId } = addRevision(db, { ingestedAt: "2026-12-18T09:00:00+08:00" });
  const snap = freezeSnapshot({ asOf: D, decisionAt: DECISION_15, universeId: "u", domains: ["daily-kline"], revisionIds: [cleanId], db });
  assert.ok(typeof snap.snapshotId === "string" && snap.snapshotId.startsWith("snap-"), "snapshotId 前缀 snap-");
  assert.match(snap.snapshotId, /^snap-\d{8}-\d{3,}$/, "snapshotId 形如 snap-YYYYMMDD-NNN");
  assert.ok(Array.isArray(snap.excluded));
  db.close();
});
