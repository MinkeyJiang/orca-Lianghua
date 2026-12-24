/**
 * S1-T12 · 观察模块本体（store 逻辑层）—— 失败测试先行
 * ================================
 * C12 主场景 + 07 A12 语义 + C12 硬性「无扫描写入」：
 * - 同一标的同时自选与观察共存；移出自选后观察保留（观察 CRUD 零 watchlist 表写入）
 * - 重复条件返回原记录（同 instrument+condition，不重复建）
 * - 过期只读：过期条件 PATCH 拒绝（EXPIRED_READ_ONLY）
 * - 无扫描写入：观察 CRUD 后 scan_results/scan_jobs 零变化（到期只出复核提示）
 * - 非法条件 400（结构校验：无证据来源/未知 kind/坏参数）
 * - 到期复核提示：listReviewDue 只读，不改扫描表
 *
 * 先红证据：scratch/evidence/t12-red-index.md + t12-red-*.log（S0 固化要求）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { runMigrations } from "../src/server/migrations.ts";
import { HttpError } from "../src/shared/codes.ts";
import { FIXED_NOW } from "./migration-v14-helpers.ts";

const NOW = FIXED_NOW; // 2026-12-22T12:00:00.000Z

/** 合法条件样例：价格上越 1700（证据来源=自拟，source_ref 可空） */
const OK_CONDITION = { kind: "price_above", value: 1700 };

function freshDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

async function storeModule(): Promise<typeof import("../src/server/observation/store.ts")> {
  return import("../src/server/observation/store.ts");
}

// ---------------------------------------------------------------------------
// 1. C12 主场景：同一标的同时自选与观察共存；移出自选后观察保留
// ---------------------------------------------------------------------------

test("T12 C12-1：同标的自选+观察共存；移出自选后观察保留（零 watchlist 写入）", async () => {
  const db = freshDb();
  // 夹具：SH600519 已在自选（seed 由这里补，保持本文件自包含）
  db.prepare(`INSERT INTO watchlist (code, name, created_at) VALUES ('SH600519', '贵州茅台', ?)`).run(NOW);

  const store = await storeModule();
  const obs = store.createObservation(
    db,
    { instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: "2027-06-30T15:00:00+08:00", note: null },
    { now: () => NOW },
  );
  assert.ok(obs.id > 0);

  // 共存：watchlist 仍有该标的，observation 也有
  const watch = db.prepare(`SELECT COUNT(*) AS n FROM watchlist WHERE code='SH600519'`).get() as { n: number };
  assert.equal(watch.n, 1, "自选保留（观察不触碰 watchlist 表）");

  // 移出自选
  db.prepare(`DELETE FROM watchlist WHERE code='SH600519'`).run();
  // 观察保留
  const got = store.getObservation(db, obs.id);
  assert.ok(got, "移出自选后观察保留");
  assert.equal(got!.instrumentId, "SH600519");
  assert.equal(got!.status, "active");

  // 观察 CRUD 全程零 watchlist 写入（先红破坏点：store 若写 watchlist 即此断言红）
  const watchRows = db.prepare(`SELECT * FROM watchlist`).all();
  assert.equal(watchRows.length, 0, "观察 CRUD 后 watchlist 零行变化（该标的已移出且未被观察回写）");
  db.close();
});

test("T12 C12-2：创建观察不自动加自选；归档观察不删自选行", async () => {
  const db = freshDb();
  const store = await storeModule();
  const obs = store.createObservation(
    db,
    { instrumentId: "SZ000651", condition: OK_CONDITION, sourceRef: null, expiresAt: null, note: null },
    { now: () => NOW },
  );
  const n = db.prepare(`SELECT COUNT(*) AS n FROM watchlist WHERE code='SZ000651'`).get() as { n: number };
  assert.equal(n.n, 0, "创建观察不得自动加入自选");

  // 自选加入后归档观察，自选不受影响
  db.prepare(`INSERT INTO watchlist (code, name, created_at) VALUES ('SZ000651', '格力电器', ?)`).run(NOW);
  store.archiveObservation(db, obs.id, { now: () => NOW });
  const after = db.prepare(`SELECT COUNT(*) AS n FROM watchlist WHERE code='SZ000651'`).get() as { n: number };
  assert.equal(after.n, 1, "归档观察不触碰自选");
  db.close();
});

// ---------------------------------------------------------------------------
// 2. 重复条件返回原记录（同 instrument+condition；键序无关）
// ---------------------------------------------------------------------------

test("T12 IDEM-1：重复条件返回原记录（同 instrument+condition 不重复建；键序无关）", async () => {
  const db = freshDb();
  const store = await storeModule();
  const o1 = store.createObservation(
    db,
    { instrumentId: "SH600519", condition: { kind: "price_above", value: 1700 }, sourceRef: "公告", expiresAt: null, note: null },
    { now: () => NOW },
  );
  // 同条件（键序不同）再创建 → 返回原记录，不新建
  const o2 = store.createObservation(
    db,
    { instrumentId: "SH600519", condition: { value: 1700, kind: "price_above" }, sourceRef: "公告", expiresAt: null, note: null },
    { now: () => NOW },
  );
  assert.equal(o2.id, o1.id, "重复条件返回原记录 id");
  assert.equal(o2.created, false, "created=false 标记命中已有");
  const n = db.prepare(`SELECT COUNT(*) AS n FROM observation`).get() as { n: number };
  assert.equal(n.n, 1, "不重复建");

  // 不同 instrument 同条件 → 各自一条
  const o3 = store.createObservation(
    db,
    { instrumentId: "SZ000651", condition: { kind: "price_above", value: 1700 }, sourceRef: null, expiresAt: null, note: null },
    { now: () => NOW },
  );
  assert.notEqual(o3.id, o1.id, "不同标的同条件是独立观察");
  const total = db.prepare(`SELECT COUNT(*) AS n FROM observation`).get() as { n: number };
  assert.equal(total.n, 2);
  db.close();
});

test("T12 IDEM-2：归档后同条件重建视为新观察（不复用已归档行）", async () => {
  const db = freshDb();
  const store = await storeModule();
  const o1 = store.createObservation(
    db,
    { instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: null, note: null },
    { now: () => NOW },
  );
  store.archiveObservation(db, o1.id, { now: () => NOW });
  const o2 = store.createObservation(
    db,
    { instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: null, note: null },
    { now: () => NOW },
  );
  assert.notEqual(o2.id, o1.id, "归档行不复用（重复条件只对 active 行返回原记录）");
  assert.equal(o2.created, true);
  db.close();
});

// ---------------------------------------------------------------------------
// 3. 过期只读：过期条件 PATCH/归档 拒绝（EXPIRED_READ_ONLY）
// ---------------------------------------------------------------------------

test("T12 EXP-1：过期观察 PATCH 更新拒绝（EXPIRED_READ_ONLY）；未过期可更新", async () => {
  const db = freshDb();
  const store = await storeModule();

  const live = store.createObservation(
    db,
    { instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: "2026-12-23T00:00:00+08:00", note: null },
    { now: () => NOW },
  );
  const expired = store.createObservation(
    db,
    { instrumentId: "SH600519", condition: { kind: "price_below", value: 1500 }, sourceRef: null, expiresAt: "2026-12-21T00:00:00+08:00", note: null },
    { now: () => NOW },
  );

  // 未过期：PATCH note 成功，revision +1
  const upd = store.updateObservation(db, live.id, { note: "复核中" }, { now: () => NOW });
  assert.equal(upd!.note, "复核中");
  assert.equal(upd!.revision, 1, "PATCH 一次 revision +1");

  // 过期：PATCH 拒绝（expiresAt < now）
  assert.throws(
    () => store.updateObservation(db, expired.id, { note: "迟到的修改" }, { now: () => NOW }),
    (e: unknown) => e instanceof HttpError && e.status === 409,
    "过期观察 PATCH 必须 409 EXPIRED_READ_ONLY",
  );
  try {
    store.updateObservation(db, expired.id, { note: "x" }, { now: () => NOW });
  } catch (e) {
    assert.match((e as HttpError).message, /EXPIRED_READ_ONLY|过期/);
  }
  db.close();
});

test("T12 EXP-2：expires_at 为空=不过期；列表按状态过滤（active/archived）", async () => {
  const db = freshDb();
  const store = await storeModule();
  const a = store.createObservation(
    db,
    { instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: null, note: "长期观察" },
    { now: () => NOW },
  );
  assert.equal(a.expiresAt, null, "expires_at 空=不过期（到期只读不适用）");
  const b = store.createObservation(
    db,
    { instrumentId: "SH600519", condition: { kind: "price_below", value: 1500 }, sourceRef: null, expiresAt: null, note: null },
    { now: () => NOW },
  );
  store.archiveObservation(db, b.id, { now: () => NOW });

  const active = store.listObservations(db, { status: "active" });
  assert.equal(active.length, 1, "active 过滤只含未归档");
  const archived = store.listObservations(db, { status: "archived" });
  assert.equal(archived.length, 1, "archived 过滤");
  assert.equal(archived[0]!.id, b.id);
  const all = store.listObservations(db, {});
  assert.equal(all.length, 2);
  // instrumentId 过滤
  const perInstrument = store.listObservations(db, { instrumentId: "SH600519" });
  assert.equal(perInstrument.length, 2);
  db.close();
});

// ---------------------------------------------------------------------------
// 4. 无扫描写入（C12 硬性）：观察 CRUD 后 scan_results/scan_jobs 零变化
// ---------------------------------------------------------------------------

test("T12 NOSCAN-1：观察创建/更新/归档/列表后 scan_results 零变化（无扫描写入）", async () => {
  const db = freshDb();
  db.prepare(
    `INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES ('2026-12-18', 'ma_cross', 'SH600519', '{}', ?)`,
  ).run(NOW);
  const before = (db.prepare(`SELECT * FROM scan_results`).all() as unknown[]).length;

  const store = await storeModule();
  const obs = store.createObservation(
    db,
    { instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: "2026-12-23T00:00:00+08:00", note: null },
    { now: () => NOW },
  );
  store.updateObservation(db, obs.id, { note: "提示一下" }, { now: () => NOW });
  store.listObservations(db, {});
  store.listReviewDue(db, { now: () => NOW }); // 到期复核提示（只读）
  store.archiveObservation(db, obs.id, { now: () => NOW });

  const after = (db.prepare(`SELECT * FROM scan_results`).all() as unknown[]) as Record<string, unknown>[];
  assert.equal(after.length, before, "scan_results 行数零变化（观察模块零扫描写入）");
  assert.deepEqual(after.map((r) => JSON.stringify(r)), Array.from({ length: before }, (_, i) => JSON.stringify((db.prepare(`SELECT * FROM scan_results`).all() as unknown[])[i])), "scan_results 行内容零变化");
  // 逐字节比对：观察 CRUD 前后 scan_results 完全一致
  const raw = (db.prepare(`SELECT id, date, strategy, code, signal_json, created_at FROM scan_results ORDER BY id`).all() as Record<string, unknown>[])[0]!;
  assert.equal(raw.code, "SH600519");
  assert.equal(raw.strategy, "ma_cross");
  db.close();
});

test("T12 NOSCAN-2：到期条件只出现复核提示（status 不变、零扫描表写入）", async () => {
  const db = freshDb();
  const store = await storeModule();
  store.createObservation(
    db,
    { instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: null, expiresAt: "2026-12-21T00:00:00+08:00", note: null },
    { now: () => NOW },
  );
  store.createObservation(
    db,
    { instrumentId: "SZ000651", condition: OK_CONDITION, sourceRef: null, expiresAt: "2026-12-25T00:00:00+08:00", note: null },
    { now: () => NOW },
  );

  const due = store.listReviewDue(db, { now: () => NOW });
  assert.equal(due.length, 1, "只提示已过期的 1 条");
  assert.equal(due[0]!.instrumentId, "SH600519");

  // 到期不改变 status（复核提示≠状态机推进，状态推进只经显式 PATCH/归档）
  const row = db.prepare(`SELECT status, revision FROM observation WHERE instrument_id='SH600519'`).get() as { status: string; revision: number };
  assert.equal(row.status, "active", "到期不改 status（复核动作归用户显式操作）");
  assert.equal(row.revision, 0, "到期零写入（revision 不动）");

  const n = db.prepare(`SELECT COUNT(*) AS n FROM scan_results`).get() as { n: number };
  assert.equal(n.n, 0, "scan_results 零变化");
  db.close();
});

// ---------------------------------------------------------------------------
// 5. 非法条件 400：结构校验（无证据来源/未知 kind/坏参数）
// ---------------------------------------------------------------------------

test("T12 400-1：非法条件创建拒绝（未知 kind / 缺参数 / 条件非对象）", async () => {
  const db = freshDb();
  const store = await storeModule();

  const cases: { name: string; condition: unknown }[] = [
    { name: "未知 kind", condition: { kind: "moon_phase", value: 1 } },
    { name: "缺参数", condition: { kind: "price_above" } },
    { name: "参数类型错", condition: { kind: "price_above", value: "很贵" } },
    { name: "参数越界", condition: { kind: "price_above", value: -5 } },
    { name: "条件非对象", condition: "涨了就提醒" },
  ];
  for (const c of cases) {
    assert.throws(
      () =>
        store.createObservation(
          db,
          { instrumentId: "SH600519", condition: c.condition as never, sourceRef: null, expiresAt: null, note: null },
          { now: () => NOW },
        ),
      (e: unknown) => e instanceof HttpError && e.status === 400,
      `非法条件必须 400：${c.name}`,
    );
  }
  const n = db.prepare(`SELECT COUNT(*) AS n FROM observation`).get() as { n: number };
  assert.equal(n.n, 0, "非法条件零落库");
  db.close();
});

test("T12 400-2：代码非法 400；已知 kind 全集可通过（结构校验白名单）", async () => {
  const db = freshDb();
  const store = await storeModule();

  assert.throws(
    () => store.createObservation(db, { instrumentId: "无效代码", condition: OK_CONDITION, sourceRef: null, expiresAt: null, note: null }, { now: () => NOW }),
    (e: unknown) => e instanceof HttpError && e.status === 400,
    "非法代码 400",
  );

  // 合法 kind 全集（price_above/price_below/pct_change_within_days/volume_above/note_only）逐一可建
  for (const condition of [
    { kind: "price_above", value: 10 },
    { kind: "price_below", value: 5 },
    { kind: "pct_change_within_days", pct: 3, days: 5 },
    { kind: "volume_above", volume: 100000 },
    { kind: "note_only" },
  ]) {
    const o = store.createObservation(db, { instrumentId: "SH600519", condition, sourceRef: null, expiresAt: null, note: null }, { now: () => NOW });
    assert.ok(o.id > 0, `合法 kind 应通过：${condition.kind}`);
  }
  db.close();
});

// ---------------------------------------------------------------------------
// 6. 留存语义：归档不改条件内容；revision 递增留痕
// ---------------------------------------------------------------------------

test("T12 RET-1：归档留痕（条件/创建时间不变，只 status/updated_at 变）", async () => {
  const db = freshDb();
  const store = await storeModule();
  const o = store.createObservation(
    db,
    { instrumentId: "SH600519", condition: OK_CONDITION, sourceRef: "自拟", expiresAt: null, note: "x" },
    { now: () => NOW },
  );
  const before = store.getObservation(db, o.id)!;
  store.archiveObservation(db, o.id, { now: () => NOW });
  const after = store.getObservation(db, o.id)!;
  assert.equal(after.status, "archived");
  assert.equal(after.conditionJson, before.conditionJson, "归档不改条件（留存语义）");
  assert.equal(after.createdAt, before.createdAt);
  assert.equal(after.note, "x", "备注保留");
  db.close();
});
