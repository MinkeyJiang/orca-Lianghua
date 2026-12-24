/**
 * S1-T06-A · v13 快照与事件账 共用夹具（非测试文件；不匹配 tests/*.test.ts glob）
 * ================================
 * 全部夹具在 os.tmpdir() 下新建临时 SQLite 文件 / :memory:，不触碰 data/ 生产库。
 * v12 基线由 runMigrations(d, { targetVersion: 12 }) 从 v1..v12 迁移生成，
 * 不读取、不复制生产库，保证 hermetic 与可重复。
 *
 * ★ 契约点（B worker 依赖，字段名不得改动——任务书 §1）：
 * - snapshot：snapshot_id / as_of / decision_at / universe_id / digest / status
 * - snapshot_item：snapshot_id / domain / instrument_id / clean_revision_id /
 *   raw_revision_id / event_at / valid_from / valid_to / published_at / ingested_at /
 *   reconstruction（★历史重建单列）/ digest_partial
 * - snapshot_gap：snapshot_id / domain / instrument_id（可空=全域缺口）/ reason
 * - event_ledger：instrument_id / event_type / event_date / published_at / ingested_at /
 *   confidence（★疑点阻断键：pending/suspected 阻断跨事件研究——语义层 B 实现）
 */

import Database from "better-sqlite3";
import { runMigrations } from "../src/server/migrations.ts";
import {
  FIXED_NOW,
  seedV10Fixture,
  makeTempDb,
  openDbFile,
  removeTempDb,
  columnsOf,
  schemaRows,
  tableRows,
  indexNames,
  tableCount,
  integrityOk,
  uniqueIndexColumns,
  type TempDb,
} from "./migration-v11-helpers.ts";

/** v11 夹具未导出的断言小件（此处补定义，不改既有公共夹具契约） */
export function foreignKeyViolations(d: Database.Database): unknown[] {
  return d.pragma("foreign_key_check") as unknown[];
}

export {
  FIXED_NOW,
  makeTempDb,
  openDbFile,
  removeTempDb,
  columnsOf,
  schemaRows,
  tableRows,
  indexNames,
  tableCount,
  integrityOk,
  uniqueIndexColumns,
  type TempDb,
};

export const NOW = FIXED_NOW;

/** v12（及更早）既有表：v13 迁移不得改动其结构或数据（v1..v12 全部 20 表） */
export const OLD_TABLES_V13 = [
  "positions",
  "watchlist",
  "kline_day",
  "stock_meta",
  "scan_results",
  "strategies",
  "risk_rules",
  "signal_tracker",
  "push_messages",
  "strategy_revision",
  "job",
  "signal_event",
  "decision",
  "exit_obligation",
  "outbox",
  "source_registry",
  "raw_revision",
  "clean_revision",
  "conflict",
  "source_check_log",
] as const;

/** v13 新增表（★B 共享契约） */
export const V13_TABLES = [
  "snapshot",
  "snapshot_item",
  "snapshot_gap",
  "event_ledger",
] as const;

export const ALL_TABLES_V13 = [...OLD_TABLES_V13, ...V13_TABLES] as const;

/** 07 v10 快照行 + 任务书 §1 要求的字段（列名 → 必须存在；★ 契约字段加 ★ 注释） */
export const REQUIRED_COLUMNS_V13: Record<string, string[]> = {
  snapshot: [
    "id",
    "snapshot_id", // ★ 如 'snap-20261222-001'
    "as_of", // 市场日
    "decision_at", // 判定时刻（带偏移 ISO）
    "universe_id",
    "digest", // 全清单内容摘要 SHA-256
    "status", // frozen / superseded（★C06-1 存储侧：旧快照永不改行）
    "created_at",
  ],
  snapshot_item: [
    "id",
    "snapshot_id", // ★ REFERENCES snapshot(snapshot_id)
    "domain", // ★
    "instrument_id", // ★
    "clean_revision_id", // 可空=缺口
    "raw_revision_id", // 可空
    "event_at",
    "valid_from",
    "valid_to",
    "published_at",
    "ingested_at",
    "reconstruction", // ★ actual|rebuilt（历史重建单列）
    "digest_partial",
  ],
  snapshot_gap: [
    "id",
    "snapshot_id", // ★
    "domain", // ★
    "instrument_id", // 可空=全域缺口
    "reason", // ★ UNAVAILABLE_AT_TIME/CONFLICT/NO_REVISION/RECONSTRUCTION_ONLY
    "detail",
  ],
  event_ledger: [
    "id",
    "instrument_id", // ★
    "event_type", // ★ split/dividend/announcement/correction
    "event_date", // 除权日/生效日
    "split_ratio",
    "dividend_per_unit",
    "published_at", // 公告时刻=市场可见
    "ingested_at",
    "source_raw_id",
    "source_provider",
    "confidence", // ★ confirmed/pending/suspected
    "notes",
  ],
};

/** 显式命名的索引（任务书 §1.2/1.4 + 全域缺口/头表查询路径） */
export const REQUIRED_INDEXES_V13 = [
  "idx_snapshot_item_snapshot", // (snapshot_id, domain, instrument_id)
  "idx_snapshot_item_clean", // (clean_revision_id)
  "idx_snapshot_gap_snapshot",
  "idx_event_ledger_instrument", // (instrument_id, event_date)
  "idx_event_ledger_confidence", // confidence
];

/** v12 基线：跑 v1..v12，再写入夹具用户数据（含 v11 登记 + v9 业务行 + raw/clean 链） */
export function buildV12(file: string, seed?: (d: Database.Database) => void): void {
  const d = openDbFile(file);
  runMigrations(d, { targetVersion: 12 });
  if (Number(d.pragma("user_version", { simple: true })) !== 12) {
    throw new Error("v12 基线构造失败：user_version 未停在 12");
  }
  seed?.(d);
  d.close();
}

/** v12 升级夹具种子：v8/v9/v10 业务行 + v11 修订链行（raw→clean） */
export function seedV12Fixture(d: Database.Database): void {
  seedV10Fixture(d); // positions/watchlist/kline_day/scan_results/signal_tracker/push_messages/job/signal_event/decision/exit_obligation/outbox
  // v11 修订链：raw_revision（published_at 时刻口径带偏移）→ clean_revision
  const src = d
    .prepare(
      `SELECT id FROM source_registry WHERE provider = 'tencent-tx' AND domain = 'daily-kline'`,
    )
    .get() as { id: number } | undefined;
  if (!src) throw new Error("v11 种子缺 tencent-tx/daily-kline——迁移未含该登记行");
  const info = d
    .prepare(
      `INSERT INTO raw_revision
         (source_id, instrument_id, domain, event_at, published_at, ingested_at, response_digest, payload)
       VALUES (?, 'SH600519', 'daily-kline', '2026-12-18', '2026-12-18T16:00:00+08:00', '2026-12-18T16:05:00+08:00', 'dg-fixture', ?)`,
    )
    .run(src.id, JSON.stringify({ close: 1700 }));
  const rawId = Number(info.lastInsertRowid);
  d.prepare(
    `INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks)
     VALUES (?, 'tv1', '元', ?, ?)`,
  ).run(rawId, JSON.stringify({ close: 1700 }), JSON.stringify({ lowLeHigh: true }));
}

/** 首跑到目标版本（v13） */
export function migrateFull(file: string): void {
  const d = openDbFile(file);
  runMigrations(d);
  d.close();
}

/** v12 全量状态（含 v13 表前的 20 表）快照，升级零丢失断言用 */
export function v12TableRows(d: Database.Database): Record<string, Record<string, unknown>[]> {
  return Object.fromEntries(OLD_TABLES_V13.map((t) => [t, tableRows(d, t)]));
}

export function tableNames(d: Database.Database): string[] {
  return schemaRows(d)
    .filter((r) => r.type === "table")
    .map((r) => r.name);
}
