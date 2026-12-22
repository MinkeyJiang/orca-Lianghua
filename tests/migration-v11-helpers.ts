/**
 * T05-A · v11 来源注册与修订链 共用夹具（非测试文件；不匹配 tests/*.test.ts glob，不会执行）
 * ================================
 * 全部夹具在 os.tmpdir() 下新建临时 SQLite 文件，不触碰 data/ 生产库。
 * v10 基线由 runMigrations(d, { targetVersion: 10 }) 从 v1..v10 迁移生成，
 * 不读取、不复制生产库，保证 hermetic 与可重复。
 *
 * ★ 契约点（B worker 依赖，字段名不得改动）：
 * - source_registry：provider / upstream_family / domain / purpose
 * - raw_revision：source_id / instrument_id / domain / event_at
 * - conflict：domain / instrument_id / event_at / candidates / status
 * - source_check_log：source_id / check_type / result
 */

import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMigrations } from "../src/server/migrations.ts";

export const FIXED_NOW = "2026-12-22T12:00:00.000Z";

/** v10（及更早）既有表：v11 迁移不得改动其结构或数据（含 v9/v10 表） */
export const OLD_TABLES = [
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
] as const;

/** v11 新增表 */
export const V11_TABLES = [
  "source_registry",
  "raw_revision",
  "clean_revision",
  "conflict",
  "source_check_log",
] as const;

export const ALL_TABLES = [...OLD_TABLES, ...V11_TABLES] as const;

/** 07 v10 治理行 + 任务书要求的字段（列名 -> 必须存在；★ 契约字段加 ★ 注释） */
export const REQUIRED_COLUMNS: Record<string, string[]> = {
  source_registry: [
    "id",
    "provider", // ★
    "upstream_family", // ★ 源族键
    "domain", // ★ 域
    "asset_class",
    "region",
    "adapter_version",
    "unit_mapping", // JSON：源单位→标准单位
    "timezone",
    "expected_update_at",
    "budget_ms",
    "entitlement_id",
    "entitlement_status",
    "purpose", // ★ D04/D05 口径
    "status",
    "notes", // 上游归属说明（侧车代理族注释落点）
  ],
  raw_revision: [
    "id",
    "source_id",
    "instrument_id", // ★ 市场前缀代码
    "domain", // ★
    "event_at", // 事件时间（带偏移 ISO）
    "published_at",
    "ingested_at",
    "response_digest",
    "payload",
    "request_ms",
    "license_version",
    "unit_raw",
  ],
  clean_revision: [
    "id",
    "raw_id",
    "transform_version",
    "unit_std",
    "payload_std",
    "business_checks",
    "isolated",
    "isolation_reason",
  ],
  conflict: [
    "id",
    "domain", // ★
    "instrument_id", // ★
    "event_at", // ★
    "candidates", // ★ JSON：[{sourceId, family, value, unit, eventAt}]
    "tolerance",
    "delta",
    "status",
    "resolution",
    "created_at",
    "resolved_at",
  ],
  source_check_log: [
    "id",
    "source_id",
    "checked_at",
    "check_type", // ★ 四级健康
    "result", // ★
    "detail",
    "latency_ms",
  ],
};

/** 显式命名的索引 */
export const REQUIRED_INDEXES = [
  "idx_raw_revision_source_instrument",
  "idx_conflict_open",
  "idx_source_check_log_source",
];

export interface TempDb {
  dir: string;
  file: string;
}

/** 新建临时库路径；断言落在 os.tmpdir() 下（绝不指向 data/ 生产库） */
export function makeTempDb(prefix = "mig-v11-"): TempDb {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, "dashboard.db");
  const tmp = fs.realpathSync(os.tmpdir());
  if (!fs.realpathSync(dir).startsWith(tmp)) {
    throw new Error(`测试库必须位于 tmpdir 内：${dir}`);
  }
  return { dir, file };
}

export function removeTempDb(t: TempDb): void {
  fs.rmSync(t.dir, { recursive: true, force: true });
}

export function openDbFile(file: string, readonly = false): Database.Database {
  const d = new Database(file, readonly ? { readonly: true } : {});
  d.pragma("foreign_keys = ON");
  return d;
}

/** 构造 v10 基线：跑 v1..v10，再写入该夹具的用户数据 */
export function buildV10(file: string, seed?: (d: Database.Database) => void): void {
  const d = openDbFile(file);
  runMigrations(d, { targetVersion: 10 });
  if (Number(d.pragma("user_version", { simple: true })) !== 10) {
    throw new Error("v10 基线构造失败：user_version 未停在 10");
  }
  seed?.(d);
  d.close();
}

/** 首跑到目标版本（v11） */
export function migrateFull(file: string): void {
  const d = openDbFile(file);
  runMigrations(d);
  d.close();
}

// ---------------------------------------------------------------------------
// v10 基线种子数据（升级夹具：既有 v8/v9/v10 表与数据零丢失）
// ---------------------------------------------------------------------------

export function seedV10Fixture(d: Database.Database): void {
  const ts = FIXED_NOW;
  d.prepare(
    `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
     VALUES ('SH510500', '中证500ETF', 10000, 6.2, '2026-12-01', '底仓', ?, ?)`,
  ).run(ts, ts);
  d.prepare(`INSERT INTO watchlist (code, name, created_at) VALUES ('SZ000651', '格力电器', ?)`).run(ts);
  d.prepare(
    `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at, adj_factor, qfq_price, amount)
     VALUES ('SH510500', '2026-12-18', 6.25, 6.32, 6.2, 6.3, 90000, 'fixture', ?, 1.0, 6.3, 567000)`,
  ).run(ts);
  d.prepare(
    `INSERT INTO scan_results (date, strategy, code, signal_json, created_at)
     VALUES ('2026-12-18', 'ma_cross', 'SH510500', ?, ?)`,
  ).run(JSON.stringify({ type: "buy", close: 6.3 }), ts);
  d.prepare(
    `INSERT INTO signal_tracker
       (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
        risk_downgraded, status, created_at, updated_at)
     VALUES ('SH510500', 'ma_cross', '2026-12-18', 'buy', 6.3, 0, 0, 'tracking', ?, ?)`,
  ).run(ts, ts);
  d.prepare(`INSERT INTO push_messages (date, title, body, sent_at, read) VALUES ('2026-12-18', 't', 'b', ?, 0)`).run(ts);

  // v9 行：legacy 修订 + job + signal_event + decision（v10 语义：signal_id 可空）
  const rev = d
    .prepare(
      `INSERT INTO strategy_revision
         (name, strategy_version, params_version, params_json, status, source, legacy, created_at, imported_at)
       VALUES ('ma_cross', 'v1', 2, ?, 'active', 'registry', 0, ?, ?)`,
    )
    .run(JSON.stringify({ fast: 7, slow: 21 }), ts, ts);
  const revId = Number(rev.lastInsertRowid);
  const job = d
    .prepare(
      `INSERT INTO job (run_key, attempt, market_date, job_type, scope, strategy_revision_id, snapshot_id, rule_digest, created_at)
       VALUES ('rk-t05a', 0, '2026-12-18', 'scan', 'research', ?, 'S-t05a', 'rules-v1', ?)`,
    )
    .run(revId, ts);
  const jobId = Number(job.lastInsertRowid);
  const ev = d
    .prepare(
      `INSERT INTO signal_event (job_id, seq, code, strategy, revision_id, event_type, outcome, created_at)
       VALUES (?, 0, 'SH510500', 'ma_cross', ?, 'candidate', 'evaluated', ?)`,
    )
    .run(jobId, revId, ts);
  const signalId = Number(ev.lastInsertRowid);
  d.prepare(
    `INSERT INTO decision (signal_id, policy_id, allowed, reasons, decided_at)
     VALUES (?, 'risk-v1', 1, '[]', ?)`,
  ).run(signalId, ts);
  // v10 语义行：signal_id 可空 + source 出口维度
  d.prepare(
    `INSERT INTO decision (signal_id, policy_id, allowed, reasons, decided_at, source)
     VALUES (NULL, 'risk-v2', 0, '["缺行业"]', ?, 'advice')`,
  ).run(ts);
  // v9 其他关联表
  d.prepare(
    `INSERT INTO exit_obligation (signal_id, strategy_revision_id, job_id, code, strategy, created_at)
     VALUES (?, ?, ?, 'SH510500', 'ma_cross', ?)`,
  ).run(signalId, revId, jobId, ts);
  d.prepare(
    `INSERT INTO outbox (event_id, topic, payload_json, created_at) VALUES ('evt-t05a', 'notify', '{}', ?)`,
  ).run(ts);
}

// ---------------------------------------------------------------------------
// legacy 来源登记种子期望（任务书第 1.6 条 + 源族识别表口径）
// ---------------------------------------------------------------------------

/** 期望的登记行（provider+domain 唯一定位）；family/purpose/status 断言用 */
export interface ExpectedRegistryRow {
  provider: string;
  domain: string;
  family: string;
  purpose: "production" | "explore" | "candidate";
  status: "active" | "paused" | "retired";
  entitlementStatus: "granted" | "unknown" | "expired" | "denied";
  notes?: string;
}

export const EXPECTED_LEGACY_REGISTRY: ExpectedRegistryRow[] = [
  // tencent（同 family='tencent' 两行：日线 + 侧车因子，显式表达同源疑点）
  { provider: "tencent-tx", domain: "daily-kline", family: "tencent", purpose: "explore", status: "active", entitlementStatus: "unknown" },
  { provider: "tencent-tx", domain: "factor", family: "tencent", purpose: "explore", status: "active", entitlementStatus: "unknown" },
  // eastmoney（同 family='eastmoney' 两行：quote 快照 + limit-pool 池）
  { provider: "eastmoney-push2", domain: "quote", family: "eastmoney", purpose: "explore", status: "active", entitlementStatus: "unknown" },
  { provider: "eastmoney-push2", domain: "limit-pool", family: "eastmoney", purpose: "explore", status: "active", entitlementStatus: "unknown" },
  // akshare-sidecar：代理族（上游仍是 tencent/eastmoney），calendar/meta
  { provider: "akshare-sidecar", domain: "calendar", family: "akshare-proxy", purpose: "explore", status: "active", entitlementStatus: "unknown" },
  { provider: "akshare-sidecar", domain: "meta", family: "akshare-proxy", purpose: "explore", status: "active", entitlementStatus: "unknown" },
  // 未授权候选（D04：不接，仅登记）
  { provider: "tushare", domain: "daily-kline", family: "tushare", purpose: "candidate", status: "paused", entitlementStatus: "unknown" },
  { provider: "tushare", domain: "factor", family: "tushare", purpose: "candidate", status: "paused", entitlementStatus: "unknown" },
  { provider: "tushare", domain: "meta", family: "tushare", purpose: "candidate", status: "paused", entitlementStatus: "unknown" },
  { provider: "investoday", domain: "quote", family: "investoday", purpose: "candidate", status: "paused", entitlementStatus: "unknown" },
  { provider: "investoday", domain: "meta", family: "investoday", purpose: "candidate", status: "paused", entitlementStatus: "unknown" },
  { provider: "ifind", domain: "limit-pool", family: "ifind", purpose: "candidate", status: "paused", entitlementStatus: "unknown" },
];

// ---------------------------------------------------------------------------
// 快照 / 摘要 / 完整性（沿用 v9 夹具风格）
// ---------------------------------------------------------------------------

export interface SchemaRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

export function schemaRows(d: Database.Database): SchemaRow[] {
  return d
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
    )
    .all() as SchemaRow[];
}

/** 既有表 + 其索引/触发器的结构快照（v11 必须零变化） */
export function oldSchemaRows(d: Database.Database): SchemaRow[] {
  const names = new Set<string>(OLD_TABLES);
  return schemaRows(d).filter((r) => names.has(r.tbl_name));
}

export function tableRows(d: Database.Database, table: string): Record<string, unknown>[] {
  return d.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all() as Record<string, unknown>[];
}

export function oldTableRows(d: Database.Database): Record<string, Record<string, unknown>[]> {
  return Object.fromEntries(OLD_TABLES.map((t) => [t, tableRows(d, t)]));
}

export interface FullState {
  userVersion: number;
  schema: SchemaRow[];
  data: Record<string, Record<string, unknown>[]>;
}

export function fullState(d: Database.Database): FullState {
  return {
    userVersion: Number(d.pragma("user_version", { simple: true })),
    schema: schemaRows(d),
    data: Object.fromEntries(ALL_TABLES.map((t) => [t, tableRows(d, t)])),
  };
}

export function sha256(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function stateDigest(d: Database.Database): string {
  return sha256(fullState(d));
}

export function integrityOk(d: Database.Database): boolean {
  const rows = d.pragma("integrity_check") as { integrity_check: string }[];
  return rows.length === 1 && rows[0]?.integrity_check === "ok";
}

export function foreignKeyViolations(d: Database.Database): unknown[] {
  return d.pragma("foreign_key_check") as unknown[];
}

export function columnsOf(d: Database.Database, table: string): string[] {
  return (d.pragma(`table_info("${table}")`) as { name: string }[]).map((c) => c.name);
}

export function indexNames(d: Database.Database): string[] {
  return (d.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name`).all() as {
    name: string;
  }[]).map((r) => r.name);
}

/** 唯一索引的列组合（含自动索引） */
export function uniqueIndexColumns(d: Database.Database, table: string): string[][] {
  const list = d.pragma(`index_list("${table}")`) as { name: string; unique: number }[];
  return list
    .filter((i) => i.unique === 1)
    .map((i) =>
      (d.pragma(`index_info("${i.name}")`) as { name: string }[]).map((c) => c.name),
    );
}

export function tableCount(d: Database.Database, table: string): number {
  return Number((d.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n);
}
