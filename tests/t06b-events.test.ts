/**
 * S1-T06-B · 事件账语义测试（先红先行版：模块未建 → 全部红）
 * ================================
 * 红线：只做语义层（src/server/snapshot/events.ts + src/server/snapshot/adjustFreeze.ts），
 * 内存夹具（内联 DDL，与 A worker v13 schema 契约一致），不改既有业务文件。
 *
 * 用例（任务书 §4 逐条 + 破坏矩阵注入点）：
 *   E1a  confirmed 事件 → 跨事件复权研究放行（原价查看不受限）
 *   E1b  pending 事件 → 跨事件复权研究 422 阻断（原价查看放行）
 *   E1c  suspected 事件 → 跨事件复权研究 422 阻断（原价查看放行）
 *   E2a  因子缺失区间 → 原价可看（数据域放行）+ 复权 422 UNAVAILABLE_AT_TIME（指向缺失区间）
 *   E2b  因子齐备 → 复权放行（不阻断）
 *   E3a  拆分净值验证：100 份×10 元 → 1:2 → 200 份×5 元，applyAdjust 前后市值均 1,000 元
 *   E3b  拆分比错误（事件账错比 1:3）→ 断言失败暴露（市值 ≠1,000）
 *   E4a  修订隔离：晚披露修订 → 旧快照 digest 不变 + 新快照反映修订
 *   E4b  同输入幂等：同 asOf+decisionAt+revisionIds → 同 snapshotId 同 digest
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { runMigrations } from "../src/server/migrations.ts";
import type { KlineRow } from "../src/shared/types.ts";
import {
  registerEvent,
  listEvents,
  eventConfidenceOf,
  gateCrossEventResearch,
  gateRawPriceView,
  checkFactorCoverage,
  gateAdjustResearch,
  EVENT_TYPES,
  CONFIDENCES,
} from "../src/server/snapshot/events.ts";
import {
  freezeAdjustSnapshot,
  snapshotDigest,
  deriveFactorsFromEvents,
  adjustedRowsFromEvents,
  verifySplitNav,
} from "../src/server/snapshot/adjustFreeze.ts";

// ---------------------------------------------------------------------------
// 共享契约内存夹具（内联 DDL；列名/枚举 = A worker v13 schema 契约）
// ---------------------------------------------------------------------------

/** 事件账夹具库：v13 契约 event_ledger（内存） */
export function ledgerDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db); // v11/v12 修订链表可用（source_raw_id 外键引用 raw_revision）
  db.exec(`
    CREATE TABLE IF NOT EXISTS event_ledger (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      instrument_id     TEXT    NOT NULL,
      event_type        TEXT    NOT NULL CHECK (event_type IN ('split','dividend','announcement','correction')),
      event_date        TEXT    NOT NULL,
      split_ratio       TEXT,
      dividend_per_unit TEXT,
      published_at      TEXT    NOT NULL,
      ingested_at       TEXT    NOT NULL,
      source_raw_id     INTEGER REFERENCES raw_revision(id),
      source_provider   TEXT,
      confidence        TEXT    NOT NULL DEFAULT 'pending' CHECK (confidence IN ('confirmed','pending','suspected')),
      notes             TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_event_ledger_instrument ON event_ledger (instrument_id, event_date);
    CREATE INDEX IF NOT EXISTS idx_event_ledger_confidence ON event_ledger (confidence);
  `);
  return db;
}

/** 快照夹具库：v13 契约 snapshot/snapshot_item/snapshot_gap（内存；语义层自持 digest） */
export function snapshotDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS snapshot (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id  TEXT    NOT NULL UNIQUE,
      as_of        TEXT    NOT NULL,
      decision_at  TEXT    NOT NULL,
      universe_id  TEXT    NOT NULL,
      digest       TEXT    NOT NULL,
      status       TEXT    NOT NULL DEFAULT 'frozen' CHECK (status IN ('frozen','superseded')),
      created_at   TEXT    NOT NULL
    );
    CREATE TABLE IF NOT EXISTS snapshot_item (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id        TEXT    NOT NULL REFERENCES snapshot(snapshot_id),
      domain             TEXT    NOT NULL,
      instrument_id      TEXT    NOT NULL,
      clean_revision_id  INTEGER,
      raw_revision_id    INTEGER,
      event_at           TEXT,
      valid_from         TEXT,
      valid_to           TEXT,
      published_at       TEXT,
      ingested_at        TEXT,
      reconstruction     TEXT    NOT NULL DEFAULT 'actual' CHECK (reconstruction IN ('actual','rebuilt')),
      digest_partial     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_snapshot_item ON snapshot_item (snapshot_id, domain, instrument_id);
    CREATE TABLE IF NOT EXISTS snapshot_gap (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      snapshot_id   TEXT    NOT NULL REFERENCES snapshot(snapshot_id),
      domain        TEXT    NOT NULL,
      instrument_id TEXT,
      reason        TEXT    NOT NULL CHECK (reason IN ('UNAVAILABLE_AT_TIME','CONFLICT','NO_REVISION','RECONSTRUCTION_ONLY')),
      detail        TEXT
    );
  `);
  return db;
}

/** clean_revision 夹具表（因子域行载体；与 v11 clean_revision 同构） */
export function revisionDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db; // raw_revision/clean_revision 由 v11 迁移自带
}

// ---------------------------------------------------------------------------
// 夹具工具
// ---------------------------------------------------------------------------

const CONFIRMED = "confirmed";
const PENDING = "pending";
const SUSPECTED = "suspected";

/** 登记一条拆分事件的便捷封装（BM 测试复用） */
export function seedSplit(
  db: Database.Database,
  overrides: Partial<Parameters<typeof registerEvent>[1]> = {},
): ReturnType<typeof registerEvent> {
  return registerEvent(db, {
    instrumentId: "SH600000",
    eventType: "split",
    eventDate: "2026-01-02",
    splitRatio: "1:2",
    publishedAt: "2026-01-01T16:00:00+08:00",
    ingestedAt: "2026-01-01T16:05:00+08:00",
    confidence: CONFIRMED,
    sourceProvider: "tencent-tx",
    ...overrides,
  });
}

/** 构造一根 K 线行（adjustFreeze/applyAdjust 消费） */
export function mkRow(
  date: string,
  close: number,
  adjFactor: number | null,
  code = "SH600000",
): KlineRow {
  return {
    code,
    date,
    open: close,
    high: close * 1.02,
    low: close * 0.98,
    close,
    volume: 10000,
    source: "test",
    updatedAt: "2026-01-01T00:00:00Z",
    adjFactor,
    qfqPrice: null,
  };
}

// ---------------------------------------------------------------------------
// E1 疑点阻断（pending/suspected → 跨事件复权研究 422；原价查看不受限）
// ---------------------------------------------------------------------------

test("T06-B E1a：confirmed 拆分事件 → 跨事件复权研究放行", () => {
  const db = ledgerDb();
  const ev = seedSplit(db, { confidence: CONFIRMED });
  assert.equal(ev.confidence, CONFIRMED, "登记应返回事件行");
  const gate = gateCrossEventResearch(db, {
    instrumentId: "SH600000",
    from: "2025-12-01",
    to: "2026-01-31",
  });
  assert.equal(gate.allowed, true, "confirmed 事件不阻断跨事件研究");
  assert.equal(gate.rawPriceAllowed, true, "原价查看恒放行");
  // 列表与置信度查询语义
  assert.equal(listEvents(db, "SH600000").length, 1);
  assert.equal(eventConfidenceOf(db, "SH600000", "2026-01-02", "split"), CONFIRMED);
});

test("T06-B E1b：pending 拆分事件 → 跨事件复权研究 422 阻断；原价查看放行", () => {
  const db = ledgerDb();
  seedSplit(db, { confidence: PENDING });
  const gate = gateCrossEventResearch(db, {
    instrumentId: "SH600000",
    from: "2025-12-01",
    to: "2026-01-31",
  });
  assert.equal(gate.allowed, false, "pending 事件必须封锁跨该事件区间的复权研究");
  assert.equal(gate.status, 422, "阻断语义 = 422");
  assert.equal(gate.code, "EVENT_PENDING", "422 理由码指向疑点事件");
  // 原价查看不受限（05/C06：阻断只限复权研究）
  const raw = gateRawPriceView(db, { instrumentId: "SH600000", from: "2025-12-01", to: "2026-01-31" });
  assert.equal(raw.allowed, true, "pending 期间原价查看不受限");
});

test("T06-B E1c：suspected 事件 → 同 pending 阻断语义", () => {
  const db = ledgerDb();
  seedSplit(db, { confidence: SUSPECTED });
  const gate = gateCrossEventResearch(db, {
    instrumentId: "SH600000",
    from: "2025-12-01",
    to: "2026-01-31",
  });
  assert.equal(gate.allowed, false);
  assert.equal(gate.status, 422);
  // 枚举锁定
  assert.deepEqual([...EVENT_TYPES], ["split", "dividend", "announcement", "correction"]);
  assert.deepEqual([...CONFIDENCES], ["confirmed", "pending", "suspected"]);
});

// ---------------------------------------------------------------------------
// E2 因子缺失阻断（C06-2）
// ---------------------------------------------------------------------------

test("T06-B E2a：缺因子区间 → 原价可看 + 复权 422 UNAVAILABLE_AT_TIME（reason 指向缺失区间）", () => {
  const db = ledgerDb();
  // 因子域覆盖夹具：仅 2026-01-03 之后有因子（01-01/01-02 缺失）
  const coverage = (date: string): boolean => date >= "2026-01-03";
  const cov = checkFactorCoverage(db, {
    instrumentId: "SH600000",
    from: "2026-01-01",
    to: "2026-01-05",
    hasFactorOn: coverage,
  });
  assert.deepEqual(cov.missingDates, ["2026-01-01", "2026-01-02"], "缺失因子日应逐日列出");
  assert.equal(cov.ok, false);

  const gate = gateAdjustResearch(db, {
    instrumentId: "SH600000",
    from: "2026-01-01",
    to: "2026-01-05",
    hasFactorOn: coverage,
  });
  assert.equal(gate.allowed, false, "缺因子区间复权任务不可启动");
  assert.equal(gate.status, 422);
  assert.equal(gate.code, "UNAVAILABLE_AT_TIME", "C06-2 语义码");
  assert.ok(
    (gate.reason ?? "").includes("2026-01-01") && (gate.reason ?? "").includes("2026-01-02"),
    "422 reason 必须明确指向缺失因子区间",
  );
  // 原价（数据域）放行
  const raw = gateRawPriceView(db, { instrumentId: "SH600000", from: "2026-01-01", to: "2026-01-05" });
  assert.equal(raw.allowed, true, "缺因子不影响原价查看");
});

test("T06-B E2b：因子齐备 → 复权放行", () => {
  const db = ledgerDb();
  const cov = checkFactorCoverage(db, {
    instrumentId: "SH600000",
    from: "2026-01-01",
    to: "2026-01-05",
    hasFactorOn: () => true,
  });
  assert.equal(cov.ok, true);
  assert.deepEqual(cov.missingDates, []);
  const gate = gateAdjustResearch(db, {
    instrumentId: "SH600000",
    from: "2026-01-01",
    to: "2026-01-05",
    hasFactorOn: () => true,
  });
  assert.equal(gate.allowed, true);
});

// ---------------------------------------------------------------------------
// E3 拆分净值验证（C06-3：applyAdjust + 事件账驱动；不改算法）
// ---------------------------------------------------------------------------

test("T06-B E3a：100 份×10 元 → 拆分 1:2 → 200 份×5 元，拆分前后市值均 1,000 元（事件账驱动 applyAdjust）", () => {
  const db = ledgerDb();
  seedSplit(db, { confidence: CONFIRMED, eventDate: "2026-01-02", splitRatio: "1:2" });
  // 事件账驱动：从事件账读回事件 → deriveFactorsFromEvents 导出逐日因子 →
  // adjustedRowsFromEvents 构造带因子行喂 applyAdjust（不重写/不改算法）
  const events = listEvents(db, "SH600000");
  assert.equal(events.length, 1);
  const dates = ["2026-01-01", "2026-01-02", "2026-01-03"];
  const factors = deriveFactorsFromEvents(events, dates);
  assert.equal(factors.get("2026-01-01"), 1, "拆分日前因子 1");
  assert.equal(factors.get("2026-01-02"), 2, "拆分日（除权日）起因子 ×2");
  assert.equal(factors.get("2026-01-03"), 2, "拆分后因子维持 ×2");

  // 原始行情：拆分前 10 元，除权日原始价腰斩 5 元（10 送 10 的 1:2 拆分）
  const rawRows = [mkRow("2026-01-01", 10, null), mkRow("2026-01-02", 5, null), mkRow("2026-01-03", 5, null)];
  const hf = adjustedRowsFromEvents(rawRows, events, "hf");
  // hf：close × 该行因子 → 10×1=10 / 5×2=10 / 5×2=10（后复权序列连续，无假跳空）
  assert.equal(hf[0]!.close, 10);
  assert.equal(hf[1]!.close, 10);
  assert.equal(hf[2]!.close, 10);

  // C06-3 净值守恒（无费用分红）：verifySplitNav 事件账口径验证
  // 拆分前 100 份×10 元=1000 元；拆分后真实份额 200 份（按行情跳变 10/5=2），
  // 事件账正确比 1:2 → unitsAfter=200、navAfter=5 → 200×5=1000 元
  const chk = verifySplitNav({ unitsBefore: 100, navBefore: 10, priceAfter: 5, event: events[0]! });
  assert.equal(chk.ok, true, `拆分净值验证应通过：${chk.reason}`);
  assert.equal(chk.valueBefore, 1000);
  assert.equal(chk.valueAfter, 1000);
  assert.equal(chk.unitsAfter, 200);
  assert.equal(chk.navAfter, 5);
  // applyAdjust 语义结论：qfq/hf 均正确消除拆分假跳空（现有算法对拆分语义正确）
  const qfq = adjustedRowsFromEvents(rawRows, events, "qfq");
  assert.equal(qfq[0]!.close, 5); // 前复权：历史 10 × (1/2) = 5
  assert.equal(qfq[1]!.close, 5); // 最新基准原样 5
});

test("T06-B E3b：拆分比错误（事件账 1:3 vs 行情实际腰斩）→ 断言失败暴露", () => {
  const db = ledgerDb();
  seedSplit(db, { confidence: CONFIRMED, eventDate: "2026-01-02", splitRatio: "1:3" });
  const events = listEvents(db, "SH600000");
  // 行情实际 1:2（10→5），事件账错记 1:3：
  // - 行情跳变 10/5=2；事件账倍数 1:3→3；两者不一致 → verifySplitNav 失败暴露；
  // - 事件账驱动因子 ×3 喂 applyAdjust：hf 后 5×3=15 ≠ 10（复权序列不连续，第二个暴露面）。
  const chk = verifySplitNav({ unitsBefore: 100, navBefore: 10, priceAfter: 5, event: events[0]! });
  assert.equal(chk.ok, false, "事件账错比 → 拆分净值验证失败暴露");
  assert.equal(chk.factorMultiple, 3);
  assert.equal(chk.priceJump, 2);
  assert.notEqual(chk.factorMultiple, chk.priceJump, "错比≠跳变（C06-3 验证捕获面）");
  assert.ok((chk.reason ?? "").includes("不一致"), `失败理由应说明错比：${chk.reason}`);
  // 事件账驱动因子夹具错比 → 复权序列不连续（10 → 15）
  const rawRows = [mkRow("2026-01-01", 10, null), mkRow("2026-01-02", 5, null)];
  const hf = adjustedRowsFromEvents(rawRows, events, "hf");
  assert.equal(hf[0]!.close, 10);
  assert.equal(hf[1]!.close, 15, "错比因子下 hf 复权序列不连续（10→15）——暴露面之二");
});

// ---------------------------------------------------------------------------
// E4 修订隔离（C06-1 快照侧语义）
// ---------------------------------------------------------------------------

test("T06-B E4a：晚披露修订 → 旧快照 digest 不变 + 新快照反映修订", () => {
  const db = snapshotDb();
  // 首版事件（D-1 日公告入库）
  const v1 = {
    instrumentId: "SH600000",
    eventType: "split" as const,
    eventDate: "2026-01-02",
    splitRatio: "1:2",
    publishedAt: "2026-01-01T16:00:00+08:00",
    ingestedAt: "2026-01-01T16:05:00+08:00",
    confidence: "confirmed" as const,
  };
  // freeze #1：decisionAt 在修订披露之前
  const snap1 = freezeAdjustSnapshot(db, {
    asOf: "2026-01-02",
    decisionAt: "2026-01-02T15:00:00+08:00",
    universeId: "u-test",
    events: [v1],
    now: "2026-01-02T15:00:05+08:00",
  });
  // 晚披露修订（published/ingested > 旧快照 decision_at）：拆分比更正 1:3
  const v2 = { ...v1, splitRatio: "1:3", publishedAt: "2026-01-02T16:00:00+08:00", ingestedAt: "2026-01-02T16:05:00+08:00" };
  // freeze #2：次日新决策时刻 → 新快照
  const snap2 = freezeAdjustSnapshot(db, {
    asOf: "2026-01-05",
    decisionAt: "2026-01-05T15:00:00+08:00",
    universeId: "u-test",
    events: [v2],
    now: "2026-01-05T15:00:05+08:00",
  });
  // C06-1：旧快照 digest 不变（晚披露修订不进旧快照）
  const snap1After = db.prepare("SELECT digest FROM snapshot WHERE snapshot_id = ?").get(snap1.snapshotId) as { digest: string };
  assert.equal(snap1After.digest, snap1.digest, "旧快照 digest 不得被晚披露修订改变");
  assert.notEqual(snap2.digest, snap1.digest, "新快照反映修订 → digest 变化");
  assert.notEqual(snap1.snapshotId, snap2.snapshotId);
});

test("T06-B E4b：同输入幂等 → 同 snapshotId 同 digest", () => {
  const db = snapshotDb();
  const ev = {
    instrumentId: "SH600000",
    eventType: "split" as const,
    eventDate: "2026-01-02",
    splitRatio: "1:2",
    publishedAt: "2026-01-01T16:00:00+08:00",
    ingestedAt: "2026-01-01T16:05:00+08:00",
    confidence: "confirmed" as const,
  };
  const a = freezeAdjustSnapshot(db, {
    asOf: "2026-01-02",
    decisionAt: "2026-01-02T15:00:00+08:00",
    universeId: "u-test",
    events: [ev],
    now: "2026-01-02T15:00:05+08:00",
  });
  const b = freezeAdjustSnapshot(db, {
    asOf: "2026-01-02",
    decisionAt: "2026-01-02T15:00:00+08:00",
    universeId: "u-test",
    events: [ev],
    now: "2026-01-02T15:00:06+08:00",
  });
  assert.equal(a.snapshotId, b.snapshotId);
  assert.equal(a.digest, b.digest);
  // digest 为 SHA-256 hex（64 位十六进制）
  assert.match(a.digest, /^[0-9a-f]{64}$/);
  assert.equal(typeof snapshotDigest, "function");
});
