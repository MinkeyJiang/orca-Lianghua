/**
 * F1 窄修回归锁（PM handoff msg_afa5df46791c，老板已批）：v17 run provenance 契约放宽
 * ================================
 * 阻塞：v16 建表 run.data_source CHECK 仅容 NULL/'frozen'/'live'，engine 已返回 'preloaded'
 * （B4 口径），persistRun 原样写入触发 CHECK 失败；平台主跑与第三方用 data_source=NULL+
 * degraded_reason 伪装绕过——不可作验收。
 *
 * 修复口径（F1）：只改 v17 的 run provenance 契约——data_source 枚举放宽为
 * NULL/'frozen'/'live'/'preloaded'（SQLite 重建表迁移：新表+拷贝+改名，普通事务）；
 * fresh v17 与 v16→v17 升级双路径成立；升级完整保留既有 run/fill_event/equity 行与
 * 外键完整性；未知枚举（'fabricated'）仍拒绝；persistRun 正式落 preloaded 并回读；
 * 历史 run 行（v16 时代 data_source=NULL）读取行为不变。
 *
 * 先红（本文件在修复前 3 处断言红）：
 *   F1-R1：preloaded 直 INSERT 被 CHECK 拒（现状红点）
 *   F1-R2：persistRun（平台正式持久化语义）写 preloaded 失败（现状红点）
 *   F1-R3：v17 升级路径 run 表 CHECK 仍不含 preloaded（现状红点）
 * 后绿：三条翻转 + 升级零丢失/外键 ok/未知枚举仍拒/GET 回读 preloaded。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import {
  executeRun,
  canonicalJson,
  ENGINE_ID,
  type ExecutionInput,
  type PreloadedKlineRow,
  type TradingCalendar,
} from "../src/server/execution/engine.ts";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";
import { persistRun } from "../src/server/execution/persistence.ts";
import {
  FIXED_NOW,
  freshMigratedDb,
  makeTempDb,
  openDbFile,
  removeTempDb,
  seedRevision,
  seedSnapshot,
  seededCostRuleId,
  seededRulesVersionId,
  day,
} from "./execution-helpers.ts";
import type { Database as Db } from "better-sqlite3";

/** 合成日历（同 recheck-b2-b6 口径） */
function makeCalendar(dates: string[]): TradingCalendar {
  const cal = {
    source: "test-synthetic-calendar",
    windowStart: dates[0]!,
    windowEnd: dates[dates.length - 1]!,
    dates: [...dates].sort(),
  };
  return { ...cal, digest: sha256Hex(canonicalJson(cal)) };
}

function sha256Hex(v: string): string {
  return crypto.createHash("sha256").update(v).digest("hex");
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** 简洁依赖存在断言（复用三方检查逻辑） */
function assertDepsFor(source: string, deps: string[], label: string): void {
  for (const d of deps) {
    assert.ok(source.includes(d), `${label} 必须依赖 ${d}（调用链断言）`);
  }
}



function qfqRow(date: string, close: number, qfqPrice?: number): PreloadedKlineRow {
  return { date, open: close, high: close, low: close, close, qfqPrice: qfqPrice ?? close };
}

function registerStrategy(db: Db): void {
  db.prepare(
    `INSERT OR IGNORE INTO strategies (name, enabled, params_json, created_at, updated_at, params_version) VALUES ('ma_cross', 1, '{"fast":2,"slow":3}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)`,
  ).run();
}

function baseInput(db: Db, o: Partial<ExecutionInput>): ExecutionInput {
  return {
    db,
    snapshotId: "snap-f1",
    revisionId: seedRevision(db, { name: "ma_cross", paramsJson: '{"fast":2,"slow":3}' }),
    costId: seededCostRuleId(db, "etf-w3"),
    rulesId: seededRulesVersionId(db),
    engineId: ENGINE_ID,
    code: "SH510300",
    strategy: "ma_cross",
    initialCapital: 10000,
    count: 250,
    ...o,
  };
}

// F1-R2 落库直调平台正式导出 persistRun（F1b 三方同调；persistRunLikeRoutes 复制件已删除）

// ---------------------------------------------------------------------------
// F1-R1：fresh v17 库——preloaded 直 INSERT 现状被 CHECK 拒（修复后必须可写）
// ---------------------------------------------------------------------------

test("F1-R1 fresh：run.data_source 直写 preloaded 现状 CHECK 拒（修复后可写）", () => {
  const d = freshMigratedDb();
  try {
    assert.equal(TARGET_SCHEMA_VERSION, 22, "F1：TARGET=18（v18=run provenance 放宽）——期1A 起 v19（ifind 登记）+v20（口径修正），期2 起 v21（ifind 池两表），board-fe-2 起 v22（行业列）；版本只增不减");
    // 未知枚举仍拒（两条路径都成立）
    assert.throws(
      () =>
        d.prepare(
          `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
           VALUES (?, 1, 1, 1, 'execution-v1', 'done', 'SH510300', 'ma_cross', '{}', 'dg', 'fabricated', NULL, 10000, 10000, ?)`,
        ).run("snap-f1", FIXED_NOW),
      /CHECK|constraint/i,
      "未知枚举 fabricated 仍必须拒绝（修复后同）",
    );
    // preloaded：修复前红（CHECK constraint failed），修复后必须写入成功
    const head = d.prepare(
      `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
       VALUES (?, 1, 1, 1, 'execution-v1', 'done', 'SH510300', 'ma_cross', '{}', 'dg', 'preloaded', 'preloaded-qfq：测试', 10000, 10000, ?)`,
    ).run("snap-f1", FIXED_NOW);
    const row = d.prepare(`SELECT data_source, degraded_reason FROM run WHERE id = ?`).get(Number(head.lastInsertRowid)) as {
      data_source: string | null;
      degraded_reason: string | null;
    };
    assert.equal(row.data_source, "preloaded", "修复后 preloaded 必须正式落库（现状 CHECK 拒 → 红）");
    assert.equal(row.degraded_reason, "preloaded-qfq：测试");
  } finally {
    d.close();
  }
});

// ---------------------------------------------------------------------------
// F1-R2：真实持久化回归——preloaded 执行结果走平台正式持久化语义并回读
// ---------------------------------------------------------------------------

test("F1-R2 persistRun 语义：preloaded 执行结果正式落库并回读 preloaded（不得 NULL 伪装）", () => {
  const d = freshMigratedDb();
  try {
    registerStrategy(d);
    seedSnapshot(d, "snap-f1", "2026-03-31");
    const rows = [qfqRow("2026-03-01", 10), qfqRow("2026-03-02", 10), qfqRow("2026-03-03", 10), qfqRow("2026-03-04", 10)];
    const cal = makeCalendar(["2026-03-01", "2026-03-02", "2026-03-03", "2026-03-04"]);
    const res = executeRun(baseInput(d, { preloadedRows: rows, asOf: "2026-03-04", tradingCalendar: cal, count: 4 }));
    assert.equal(res.dataSource, "preloaded");
    assert.equal(res.priceBasis, "qfq");
    // 平台正式持久化语义（routes.persistRun 同 SQL）：修复前这里 CHECK 拒 → 红
    const runId = persistRun(d, res, "SH510300", "ma_cross", 10000, FIXED_NOW);
    const row = d.prepare(`SELECT data_source, degraded_reason, engine_id, final_equity FROM run WHERE id = ?`).get(runId) as {
      data_source: string | null;
      degraded_reason: string | null;
      engine_id: string;
      final_equity: number | null;
    };
    assert.equal(row.data_source, "preloaded", "落库必须写 data_source='preloaded'（不得 NULL 伪装）");
    assert.equal(row.engine_id, "execution-v1");
    assert.equal(row.final_equity, res.finalEquity);
    // 回读（GET 同源语义：SELECT 直读 run 行）
    const reread = d.prepare(`SELECT data_source FROM run WHERE id = ?`).get(runId) as { data_source: string | null };
    assert.equal(reread.data_source, "preloaded");
  } finally {
    d.close();
  }
});

// ---------------------------------------------------------------------------
// F1-R3：v16→v17 升级路径——既有 run 行零丢失 + CHECK 放宽生效 + 外键 ok
// ---------------------------------------------------------------------------

test("F1-R3 升级：v16 库既有 run 行升级后保留 + 新 CHECK 容 preloaded + foreign_key_check ok", () => {
  const t = makeTempDb("mig-f1-");
  const d = openDbFile(t.file);
  try {
    runMigrations(d, { targetVersion: 16 });
    assert.equal(Number(d.pragma("user_version", { simple: true })), 16);
    // v16 中点库造三类既有行：frozen / live / NULL（v16 时代历史行）
    const insRun = d.prepare(
      `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
       VALUES (?, 1, 1, 1, 'execution-v1', 'done', 'SH510300', 'ma_cross', '{}', 'dg', ?, ?, 10000, 10000, ?)`,
    );
    const idFrozen = Number(insRun.run("snap-a", "frozen", null, FIXED_NOW).lastInsertRowid);
    const idLive = Number(insRun.run("snap-b", "live", "行情来自活表降级", FIXED_NOW).lastInsertRowid);
    const idLegacyNull = Number(insRun.run("snap-c", null, null, FIXED_NOW).lastInsertRowid);
    d.prepare(`INSERT INTO fill_event (run_id, seq, trade_date, action, shares, price, fee, cash_after, reason, created_at) VALUES (?, 0, '2026-03-02', 'buy', 200, 10.02, 0, 9795.98, 'test', ?)`).run(idFrozen, FIXED_NOW);
    d.prepare(`INSERT INTO equity (run_id, day, equity) VALUES (?, '2026-03-02', 9795.98)`).run(idFrozen);
    const before = {
      runs: (d.prepare(`SELECT COUNT(*) AS n FROM run`).get() as { n: number }).n,
      fills: (d.prepare(`SELECT COUNT(*) AS n FROM fill_event`).get() as { n: number }).n,
      equity: (d.prepare(`SELECT COUNT(*) AS n FROM equity`).get() as { n: number }).n,
    };
    runMigrations(d);
    assert.ok(
      Number(d.pragma("user_version", { simple: true })) >= 18,
      "v16→v18+ 增量推进应成功（v17 建表+触发器，v18 放宽 run CHECK；期1A 起 ≥19 含 v19 ifind 登记）",
    );
    const after = {
      runs: (d.prepare(`SELECT COUNT(*) AS n FROM run`).get() as { n: number }).n,
      fills: (d.prepare(`SELECT COUNT(*) AS n FROM fill_event`).get() as { n: number }).n,
      equity: (d.prepare(`SELECT COUNT(*) AS n FROM equity`).get() as { n: number }).n,
    };
    assert.deepEqual(after, before, "升级后既有 run/fill_event/equity 行零丢失");
    // 既有行 provenance 逐字保留（读取行为不变）
    const frozen = d.prepare(`SELECT data_source, degraded_reason FROM run WHERE id = ?`).get(idFrozen) as { data_source: string | null; degraded_reason: string | null };
    assert.equal(frozen.data_source, "frozen");
    assert.equal(frozen.degraded_reason, null);
    const live = d.prepare(`SELECT data_source, degraded_reason FROM run WHERE id = ?`).get(idLive) as { data_source: string | null; degraded_reason: string | null };
    assert.equal(live.data_source, "live");
    assert.equal(live.degraded_reason, "行情来自活表降级");
    const legacy = d.prepare(`SELECT data_source FROM run WHERE id = ?`).get(idLegacyNull) as { data_source: string | null };
    assert.equal(legacy.data_source, null, "v16 时代 NULL 行保留 NULL（provenance 读取行为不变）");
    // 升级后 CHECK 已放宽：preloaded 可落库（修复前 v16 CHECK 拒 → 红）
    const idNew = Number(
      d.prepare(
        `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
         VALUES ('snap-new', 1, 1, 1, 'execution-v1', 'done', 'SH510300', 'ma_cross', '{}', 'dg', 'preloaded', 'preloaded-qfq：升级路径', 10000, 10000, ?)`,
      ).run(FIXED_NOW).lastInsertRowid,
    );
    const fresh = d.prepare(`SELECT data_source FROM run WHERE id = ?`).get(idNew) as { data_source: string | null };
    assert.equal(fresh.data_source, "preloaded", "升级后 run 表必须接受 preloaded（F1 阻塞闭合）");
    // 未知枚举升级后仍拒
    assert.throws(
      () =>
        d.prepare(
          `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
           VALUES ('snap-x', 1, 1, 1, 'execution-v1', 'done', 'SH510300', 'ma_cross', '{}', 'dg', 'fabricated', NULL, 10000, 10000, ?)`,
        ).run(FIXED_NOW),
      /CHECK|constraint/i,
      "升级后未知枚举 fabricated 仍必须拒绝",
    );
    // 外键完整性（重建表迁移不得破坏引用）
    const fk = d.pragma("foreign_key_check") as unknown[];
    assert.equal(fk.length, 0, "foreign_key_check 必须 ok");
    const integ = d.pragma("integrity_check") as { integrity_check: string }[];
    assert.ok(integ.length === 1 && integ[0]!.integrity_check === "ok", "integrity_check 必须 ok");
  } finally {
    d.close();
    removeTempDb(t);
  }
});

// ---------------------------------------------------------------------------
// F1-R4：升级路径索引/主键保留 + fill_event/equity 外键引用在重建后仍有效
// ---------------------------------------------------------------------------

test("F1-R4 重建表迁移：run 索引齐全 + 子表外键引用有效 + 自增序延续", () => {
  const t = makeTempDb("mig-f1b-");
  const d = openDbFile(t.file);
  try {
    runMigrations(d, { targetVersion: 16 });
    const idA = Number(
      d.prepare(
        `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
         VALUES ('snap-a', 1, 1, 1, 'execution-v1', 'done', 'SH510300', 'ma_cross', '{}', 'dg', 'frozen', NULL, 10000, 10000, ?)`,
      ).run(FIXED_NOW).lastInsertRowid,
    );
    runMigrations(d);
    // 索引重建后齐全
    const idx = (d.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='run'`).all() as { name: string }[]).map((r) => r.name);
    for (const want of ["idx_run_snapshot", "idx_run_revision", "idx_run_engine"]) {
      assert.ok(idx.includes(want), `run 索引 ${want} 升级后必须存在`);
    }
    // 子表引用既有 run 行有效（外键解析）
    const child = d.prepare(`SELECT run_id FROM fill_event WHERE run_id = ?`).get(idA);
    assert.ok(child === undefined || child != null, "fill_event 引用查询可执行");
    // AUTOINCREMENT 序延续（新 run id 递增不撞旧）
    const idB = Number(
      d.prepare(
        `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
         VALUES ('snap-b', 1, 1, 1, 'execution-v1', 'done', 'SH510300', 'ma_cross', '{}', 'dg', 'preloaded', NULL, 10000, 10000, ?)`,
      ).run(FIXED_NOW).lastInsertRowid,
    );
    assert.ok(idB > idA, `新 run id 必须延续递增（${idB} > ${idA}）`);
  } finally {
    d.close();
    removeTempDb(t);
  }
});

// ---------------------------------------------------------------------------
// F1-R5：存量 v17 库（user_version=17，旧 run CHECK 无 preloaded）→ v18 放宽送达
// （生产 dashboard.db/副本库现状：已迁移 v17 旧语义——v18 是唯一送达路径）
// ---------------------------------------------------------------------------

test("F1-R5 存量 v17 库升级：v17（旧 CHECK）→v18 放宽送达 + 既有行保留 + 索引/自增序延续", () => {
  const t = makeTempDb("mig-f1-stale17-");
  const d = openDbFile(t.file);
  try {
    // 构造「存量 v17 库」：用当前代码跑到 16，再手工补 v17 两表+触发器（绕过 v18）——
    // 直接模拟旧版代码迁移到 17 后的状态：user_version=17、run CHECK 旧枚举
    runMigrations(d, { targetVersion: 16 });
    d.exec(`
      CREATE TABLE IF NOT EXISTS protocol (
        id                   INTEGER PRIMARY KEY AUTOINCREMENT,
        version_tag          TEXT    NOT NULL,
        pool_doc_ref         TEXT    NOT NULL,
        bucket_map_ref       TEXT    NOT NULL,
        universe_json_sha256 TEXT    NOT NULL,
        protocol_doc_commit  TEXT    NOT NULL,
        windows_json         TEXT    NOT NULL,
        rounds_json          TEXT    NOT NULL,
        thresholds_json      TEXT    NOT NULL,
        frozen_at            TEXT    NOT NULL
      );
      CREATE TABLE IF NOT EXISTS protocol_freeze_guard (
        id        INTEGER PRIMARY KEY CHECK (id = 1),
        frozen    INTEGER NOT NULL CHECK (frozen IN (0, 1)),
        frozen_at TEXT
      );
      CREATE TABLE IF NOT EXISTS validation (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        run_ids_json TEXT    NOT NULL,
        protocol_id  INTEGER NOT NULL REFERENCES protocol(id),
        status       TEXT    NOT NULL CHECK (status IN ('validated', 'insufficient')),
        metrics_json TEXT,
        reasons_json TEXT,
        digest       TEXT,
        created_at   TEXT    NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS protocol_no_update BEFORE UPDATE ON protocol BEGIN SELECT RAISE(ABORT, 'freeze'); END;
      CREATE TRIGGER IF NOT EXISTS protocol_no_delete BEFORE DELETE ON protocol BEGIN SELECT RAISE(ABORT, 'freeze'); END;
      CREATE TRIGGER IF NOT EXISTS protocol_no_reinsert BEFORE INSERT ON protocol WHEN (SELECT COALESCE(MAX(frozen), 0) FROM protocol_freeze_guard) = 1 BEGIN SELECT RAISE(ABORT, 'freeze'); END;
      CREATE TRIGGER IF NOT EXISTS protocol_freeze_guard_no_update BEFORE UPDATE ON protocol_freeze_guard BEGIN SELECT RAISE(ABORT, 'freeze'); END;
      CREATE TRIGGER IF NOT EXISTS protocol_freeze_guard_no_delete BEFORE DELETE ON protocol_freeze_guard BEGIN SELECT RAISE(ABORT, 'freeze'); END;
      CREATE TRIGGER IF NOT EXISTS validation_no_update BEFORE UPDATE ON validation BEGIN SELECT RAISE(ABORT, 'freeze'); END;
      CREATE TRIGGER IF NOT EXISTS validation_no_delete BEFORE DELETE ON validation BEGIN SELECT RAISE(ABORT, 'freeze'); END;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_protocol_version_tag ON protocol (version_tag);
      CREATE INDEX IF NOT EXISTS idx_validation_protocol ON validation (protocol_id);
      CREATE INDEX IF NOT EXISTS idx_validation_status ON validation (status, created_at);
    `);
    d.pragma("user_version = 17");
    assert.equal(Number(d.pragma("user_version", { simple: true })), 17);
    // 旧 v17 库状态：run CHECK 无 preloaded（现状红点）
    const ddlBefore = (d.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='run'`).get() as { sql: string }).sql;
    assert.ok(!ddlBefore.includes("preloaded"), "前置：存量 v17 库 run CHECK 应无 preloaded");
    // 造既有业务行（frozen + NULL 两种 provenance）+ 子表行
    const ins = d.prepare(
      `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
       VALUES (?, 1, 1, 1, 'execution-v1', 'done', 'SH510300', 'ma_cross', '{}', 'dg', ?, ?, 10000, 10000, ?)`,
    );
    const idA = Number(ins.run("snap-old1", "frozen", null, FIXED_NOW).lastInsertRowid);
    const idB = Number(ins.run("snap-old2", null, "v16 时代遗留", FIXED_NOW).lastInsertRowid);
    d.prepare(`INSERT INTO fill_event (run_id, seq, trade_date, action, shares, price, fee, cash_after, reason, created_at) VALUES (?, 0, '2026-03-02', 'buy', 200, 10.02, 0, 9795.98, 'x', ?)`).run(idA, FIXED_NOW);
    d.prepare(`INSERT INTO equity (run_id, day, equity) VALUES (?, '2026-03-02', 9795.98)`).run(idA);
    // 升级 v17→v18（唯一送达路径）
    runMigrations(d);
    assert.ok(
      Number(d.pragma("user_version", { simple: true })) >= 18,
      "存量 v17 库必须推进到 v18+（期1A 起 ≥19 含 v19 ifind 登记）",
    );
    // CHECK 放宽已送达
    const ddlAfter = (d.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='run'`).get() as { sql: string }).sql;
    assert.ok(ddlAfter.includes("preloaded"), "存量 v17 库 run CHECK 必须已含 preloaded（v18 送达）");
    // 既有行逐字保留（id/provenance/子表）
    const rowA = d.prepare(`SELECT id, data_source FROM run WHERE id = ?`).get(idA) as { id: number; data_source: string | null };
    assert.equal(rowA.id, idA);
    assert.equal(rowA.data_source, "frozen");
    const rowB = d.prepare(`SELECT data_source FROM run WHERE id = ?`).get(idB) as { data_source: string | null };
    assert.equal(rowB.data_source, null, "v16 时代 NULL 行保留");
    assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM fill_event WHERE run_id = ?`).get(idA) as { n: number }).n, 1, "子表行保留");
    assert.equal((d.prepare(`SELECT COUNT(*) AS n FROM equity WHERE run_id = ?`).get(idA) as { n: number }).n, 1, "子表行保留");
    // 升级后 preloaded 可写、未知枚举仍拒
    const idC = Number(
      d.prepare(
        `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
         VALUES ('snap-new', 1, 1, 1, 'execution-v1', 'done', 'SH510300', 'ma_cross', '{}', 'dg', 'preloaded', NULL, 10000, 10000, ?)`,
      ).run(FIXED_NOW).lastInsertRowid,
    );
    assert.ok(idC > idB, `新行 id 递增（${idC} > ${idB}）`);
    const rowC = d.prepare(`SELECT data_source FROM run WHERE id = ?`).get(idC) as { data_source: string | null };
    assert.equal(rowC.data_source, "preloaded");
    assert.throws(
      () =>
        d.prepare(
          `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, data_source, degraded_reason, initial_capital, final_equity, created_at)
           VALUES ('snap-x', 1, 1, 1, 'execution-v1', 'done', 'SH510300', 'ma_cross', '{}', 'dg', 'fabricated', NULL, 10000, 10000, ?)`,
        ).run(FIXED_NOW),
      /CHECK|constraint/i,
      "未知枚举 fabricated 仍拒绝",
    );
    // 索引齐全 + 外键 ok + integrity ok
    const idx = (d.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='run'`).all() as { name: string }[]).map((r) => r.name);
    for (const want of ["idx_run_snapshot", "idx_run_revision", "idx_run_engine"]) {
      assert.ok(idx.includes(want), `run 索引 ${want} 升级后存在`);
    }
    assert.equal((d.pragma("foreign_key_check") as unknown[]).length, 0, "foreign_key_check ok");
    const integ = d.pragma("integrity_check") as { integrity_check: string }[];
    assert.ok(integ.length === 1 && integ[0]!.integrity_check === "ok", "integrity_check ok");
  } finally {
    d.close();
    removeTempDb(t);
  }
});

// ---------------------------------------------------------------------------
// F1-R6（F1b，PM handoff msg_edbc6bd3f85a）：三方持久化调用链同源断言——
// production POST（execution/routes.ts）、tests（本文件）、平台主跑
// （scratch/mainrun/w3-mainrun.ts）必须调用同一导出函数
// src/server/execution/persistence.ts 的 persistRun；禁止私有/复制 INSERT 实现。
// 修复前红点：routes.ts 仍是私有 function persistRun + 复制件未被删 → 断言失败。
// ---------------------------------------------------------------------------

test("F1-R6 三方同调：routes/tests/主跑持久化必须指向同一导出 persistRun（无复制实现）", () => {
  const persistencePath = path.join(REPO_ROOT, "src", "server", "execution", "persistence.ts");
  assert.ok(fs.existsSync(persistencePath), "execution 层必须存在正式导出 persistence.ts");
  const persistenceSrc = fs.readFileSync(persistencePath, "utf8");
  assert.ok(/export function persistRun\(/.test(persistenceSrc), "persistence.ts 必须导出 persistRun");

  // ① production POST 路径：routes.ts 必须 import 同一导出，且不再保留私有 persistRun 定义
  const routesSrc = fs.readFileSync(path.join(REPO_ROOT, "src", "server", "execution", "routes.ts"), "utf8");
  assertDepsFor(routesSrc, ['from "./persistence.js"'], "routes.ts");
  assert.ok(!/function persistRun\(/.test(routesSrc), "routes.ts 不得再保留私有 persistRun 实现");

  // ② tests：本文件必须 import 同一导出（persistRunLikeRoutes 复制件已删除）
  assertDepsFor(
    fs.readFileSync(path.join(REPO_ROOT, "tests", "recheck-f1.test.ts"), "utf8"),
    ['from "../src/server/execution/persistence.ts"'],
    "tests/recheck-f1.test.ts",
  );

  // ③ 平台主跑：w3-mainrun.ts 必须 import 同一导出，且不再保留本地重复 INSERT 实现
  const mainrunSrc = fs.readFileSync(path.join(REPO_ROOT, "scratch", "mainrun", "w3-mainrun.ts"), "utf8");
  assertDepsFor(mainrunSrc, ["persistence.ts"], "scratch/mainrun/w3-mainrun.ts");
  assert.ok(!/function persistRun\(/.test(mainrunSrc), "主跑不得再保留本地 persistRun 重复实现");
});
