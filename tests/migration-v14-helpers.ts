/**
 * S1-T12 · 观察与偏好 共用夹具（非测试文件；不匹配 tests/*.test.ts glob，不会执行）
 * ================================
 * 全部夹具在 os.tmpdir() 下新建临时 SQLite 文件 / :memory:，不触碰 data/ 生产库。
 * v13 基线由 runMigrations(d, { targetVersion: 13 }) 从 v1..v13 迁移生成，
 * 不读取、不复制生产库，保证 hermetic 与可重复。
 *
 * ★ 契约点（07 A12 接口 + 07 v10 实体行 observation/preferences；字段名不得改动）：
 * - observation：instrument_id / source_ref / condition / expires_at / revision / status / created_at
 *   （+ repeat_key 幂等定位：同 instrument+condition 重复创建返回原记录）
 * - preferences：user_key / pref_key / pref_value（键值偏好，密度等）
 */

import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMigrations } from "../src/server/migrations.ts";
import { canonicalCondition } from "../src/server/observation/condition.ts";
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

/** v13（及更早）既有表：v14 迁移不得改动其结构或数据（v1..v13 全部 25 表） */
export const OLD_TABLES_V14 = [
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
  "snapshot",
  "snapshot_item",
  "snapshot_gap",
  "event_ledger",
] as const;

/** v14 新增表（07 v10 实体行「新增 observation、preferences」） */
export const V14_TABLES = ["observation", "preferences"] as const;

export const ALL_TABLES_V14 = [...OLD_TABLES_V14, ...V14_TABLES] as const;

/** 07 A12 + 任务书 §1 要求的字段（列名 → 必须存在；★ 契约字段加 ★ 注释） */
export const REQUIRED_COLUMNS_V14: Record<string, string[]> = {
  observation: [
    "id",
    "instrument_id", // ★ 标的（SH510500 等；观察与自选独立，不写 watchlist）
    "source_ref", // ★ 条件来源说明（如 自拟/公告事件；可空=无来源引用）
    "condition", // ★ JSON：条件结构（kind + 参数；非法结构 API 层 400）
    "condition_digest", // ★ 幂等键：canonical(condition) SHA-256（同 instrument+condition 重复→原记录）
    "expires_at", // ★ 到期时刻（ISO 带偏移；到期只读——PATCH 拒绝 EXPIRED_READ_ONLY）
    "review_note", // 到期复核任务提示的人读说明（到期只出提示，不触发扫描——C12）
    "revision", // ★ 乐观并发/修订号，PATCH 一次 +1
    "status", // ★ active/archived（归档不删行；列表可按状态过滤）
    "created_at", // ★
    "updated_at",
  ],
  preferences: [
    "id",
    "user_key", // 单用户部署恒 'local'；键值偏好按 user 隔离
    "pref_key", // ★ 如 density（列表密度）
    "pref_value", // ★ JSON 标量值（字符串/数字/布尔）
    "created_at",
    "updated_at",
  ],
};

/** 显式命名的索引（列表过滤/幂等定位/到期提示路径） */
export const REQUIRED_INDEXES_V14 = [
  "idx_observation_instrument", // (instrument_id, status)
  "idx_observation_condition_digest", // (instrument_id, condition_digest)——重复条件定位
  "idx_observation_expires", // (expires_at)——到期复核提示查询路径
  "idx_preferences_user_key", // (user_key, pref_key)
];

/** v13 基线：跑 v1..v13，再写入夹具用户数据（自选 + 扫描行，供 C12 共存/无扫描写入断言） */
export function buildV13(file: string, seed?: (d: Database.Database) => void): void {
  const d = openDbFile(file);
  runMigrations(d, { targetVersion: 13 });
  if (Number(d.pragma("user_version", { simple: true })) !== 13) {
    throw new Error("v13 基线构造失败：user_version 未停在 13");
  }
  seed?.(d);
  d.close();
}

/** v13 升级夹具种子：v10 业务行（positions 等）+ 自选 1 行 + scan_results 1 行 + push_messages 1 行 */
export function seedV13Fixture(d: Database.Database): void {
  seedV10Fixture(d); // positions/watchlist/kline_day/scan_results/signal_tracker/push_messages/job/signal_event/decision/exit_obligation/outbox
  const ts = FIXED_NOW;
  d.prepare(`INSERT INTO watchlist (code, name, created_at) VALUES ('SH600519', '贵州茅台', ?)`).run(ts);
  d.prepare(
    `INSERT INTO scan_results (date, strategy, code, signal_json, created_at)
     VALUES ('2026-12-19', 'ma_cross', 'SH600519', ?, ?)`,
  ).run(JSON.stringify({ type: "buy", reason: "均线金叉" }), ts);
  d.prepare(
    `INSERT INTO push_messages (date, title, body, sent_at, read) VALUES ('2026-12-19', '盘后速递 · 2026-12-19', 'T12 夹具', ?, 0)`,
  ).run(ts);
}

/** 首跑到目标版本（v14） */
export function migrateFull(file: string): void {
  const d = openDbFile(file);
  runMigrations(d);
  d.close();
}

/** v13 全量状态快照，升级零丢失断言用 */
export function v13TableRows(d: Database.Database): Record<string, Record<string, unknown>[]> {
  return Object.fromEntries(OLD_TABLES_V14.map((t) => [t, tableRows(d, t)]));
}

export function tableNames(d: Database.Database): string[] {
  return schemaRows(d)
    .filter((r) => r.type === "table")
    .map((r) => r.name);
}

/** 条件结构 canonical 化（键排序递归），观察条件幂等键与库内 condition_digest 同口径 */
export function canonicalJson(value: unknown): string {
  return canonicalCondition(value);
}

export function conditionDigest(condition: unknown): string {
  return crypto.createHash("sha256").update(canonicalJson(condition)).digest("hex");
}
