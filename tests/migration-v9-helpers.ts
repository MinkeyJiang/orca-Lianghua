/**
 * T03-D · v9 迁移测试共用夹具（非测试文件；glob tests/**\/*.test.ts 不会执行本文件）
 * ================================
 * 全部夹具在 os.tmpdir() 下新建临时 SQLite 文件，不触碰 data/ 生产库。
 * v8 基线由 runMigrations(d, { targetVersion: 8 }) 从克隆 v1..v8 迁移生成，
 * 不读取、不复制生产库，保证 hermetic 与可重复。
 */

import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMigrations } from "../src/server/migrations.ts";

export const FIXED_NOW = "2026-12-18T08:00:00.000Z";

/** v8（及更早）既有表：v9 迁移不得改动其结构或数据 */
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
] as const;

/** v9 新增表 */
export const V9_TABLES = [
  "strategy_revision",
  "job",
  "signal_event",
  "decision",
  "exit_obligation",
  "outbox",
] as const;

export const ALL_TABLES = [...OLD_TABLES, ...V9_TABLES] as const;

/** 07 v9 行 + 任务书要求的字段（列名 -> 必须存在） */
export const REQUIRED_COLUMNS: Record<string, string[]> = {
  strategy_revision: [
    "id",
    "name",
    "strategy_version",
    "params_version",
    "params_json",
    "status",
    "source",
    "legacy",
    "created_at",
    "imported_at",
  ],
  job: [
    "id",
    "run_key",
    "attempt",
    "state",
    "parent_job_id",
    "market_date",
    "job_type",
    "scope",
    "strategy_revision_id",
    "snapshot_id",
    "rule_digest",
    "lease_owner",
    "lease_expires_at",
    "heartbeat_at",
    "state_revision",
    "trace_id",
    "count_planned",
    "count_excluded",
    "count_evaluated",
    "count_missing",
    "count_failed",
    "count_signals",
    "count_exits",
    "count_unique_securities",
    "created_at",
    "started_at",
    "ended_at",
    "error_class",
  ],
  signal_event: [
    "id",
    "job_id",
    "seq",
    "code",
    "strategy",
    "revision_id",
    "event_type",
    "outcome",
    "judgement",
    "reason",
    "raw_event_json",
    "created_at",
  ],
  decision: [
    "id",
    "signal_id",
    "policy_id",
    "validation_id",
    "risk_flags",
    "allowed",
    "reasons",
    "exit_pending",
    "decided_at",
    "trace_id",
  ],
  exit_obligation: [
    "id",
    "signal_id",
    "strategy_revision_id",
    "job_id",
    "code",
    "strategy",
    "status",
    "reason",
    "created_at",
    "resolved_at",
  ],
  outbox: [
    "id",
    "event_id",
    "topic",
    "payload_json",
    "status",
    "attempts",
    "created_at",
    "sent_at",
    "last_error",
  ],
};

/** 显式命名的索引（唯一约束的自动索引另测） */
export const REQUIRED_INDEXES = [
  "idx_job_market_date",
  "idx_job_state",
  "idx_job_parent",
  "idx_signal_event_job_pair",
  "idx_signal_event_job_type",
  "idx_signal_event_revision",
  "idx_decision_signal",
  "idx_exit_obligation_status",
  "idx_exit_obligation_revision",
  "idx_outbox_status",
  "idx_strategy_revision_strategy",
  "idx_strategy_revision_legacy_unique",
];

export type FixtureKind =
  | "empty"
  | "normal"
  | "null-columns"
  | "same-day-duplicates"
  | "unread-notifications"
  | "positions-incomplete-tracking";

export const FIXTURE_KINDS: FixtureKind[] = [
  "empty",
  "normal",
  "null-columns",
  "same-day-duplicates",
  "unread-notifications",
  "positions-incomplete-tracking",
];

export interface TempDb {
  dir: string;
  file: string;
}

/** 新建临时库路径；断言落在 os.tmpdir() 下（绝不指向 data/ 生产库） */
export function makeTempDb(prefix = "mig-v9-"): TempDb {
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

/** 构造 v8 基线：跑 v1..v8，再写入该夹具的用户数据 */
export function buildV8(file: string, seed?: (d: Database.Database) => void): void {
  const d = openDbFile(file);
  runMigrations(d, { targetVersion: 8 });
  if (Number(d.pragma("user_version", { simple: true })) !== 8) {
    throw new Error("v8 基线构造失败：user_version 未停在 8");
  }
  seed?.(d);
  d.close();
}

/** 首跑到目标版本（v9） */
export function migrateFull(file: string): void {
  const d = openDbFile(file);
  runMigrations(d);
  d.close();
}

// ---------------------------------------------------------------------------
// 夹具数据（全部显式常量，禁止外部取数/系统时钟参与关键断言）
// ---------------------------------------------------------------------------

function seedCommon(d: Database.Database): void {
  const ts = FIXED_NOW;
  d.prepare(
    `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run("SH510500", "中证500ETF", 10000, 6.2, "2026-12-01", "底仓", ts, ts);
  d.prepare(
    `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run("HK00700", "腾讯控股", 200, 320, null, "港股", ts, ts);

  d.prepare(`INSERT INTO watchlist (code, name, created_at) VALUES (?, ?, ?)`).run(
    "SZ000651",
    "格力电器",
    ts,
  );

  const insK = d.prepare(
    `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at, adj_factor, qfq_price, amount)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insK.run("SH510500", "2026-12-16", 6.1, 6.15, 6.05, 6.1, 100000, "fixture", ts, 1.0, 6.1, 610000);
  insK.run("SH510500", "2026-12-17", 6.15, 6.3, 6.1, 6.25, 120000, "fixture", ts, 1.0, 6.25, 750000);
  insK.run("SH510500", "2026-12-18", 6.25, 6.32, 6.2, 6.3, 90000, "fixture", ts, 1.0, 6.3, 567000);

  d.prepare(
    `INSERT INTO stock_meta (code, name, list_date, is_st, note, expense_ratio, tracking_error)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run("SH510500", "中证500ETF", "2013-03-15", 0, "拆分口径已核", 0.005, 0.0012);
  d.prepare(`INSERT INTO stock_meta (code, name, list_date, is_st) VALUES (?, ?, ?, ?)`).run(
    "SZ000651",
    "格力电器",
    "1996-11-18",
    0,
  );

  d.prepare(
    `INSERT INTO scan_results (date, strategy, code, signal_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    "2026-12-18",
    "ma_cross",
    "SH510500",
    JSON.stringify({ type: "buy", reason: "均线金叉", close: 6.3 }),
    ts,
  );
  d.prepare(
    `INSERT INTO scan_results (date, strategy, code, signal_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    "2026-12-18",
    "breakout",
    "SZ000651",
    JSON.stringify({ type: "buy", reason: "突破20日新高", close: 42.5 }),
    ts,
  );

  d.prepare(
    `INSERT INTO signal_tracker
       (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
        risk_downgraded, status, t1_return, t1_date, t5_return, t5_date, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run("SH510500", "ma_cross", "2026-12-18", "buy", 6.3, 0, 0, "tracking", null, null, null, null, ts, ts);
  d.prepare(
    `INSERT INTO signal_tracker
       (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
        risk_downgraded, status, t1_return, t1_date, t5_return, t5_date, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run("SZ000651", "breakout", "2026-12-17", "buy", 42.5, 0, 0, "done", 0.5, "2026-12-18", 1.2, "2026-12-24", ts, ts);

  // 注册表用户改动（v8 语义：params_version 2，参数非种子值）
  d.prepare(`UPDATE strategies SET params_json = ?, params_version = 2, updated_at = ? WHERE name = 'breakout'`)
    .run(JSON.stringify({ lookback: 10, slow: 20 }), ts);
}

function seedPush(d: Database.Database, rows: Array<{ date: string; read: number }>): void {
  const ins = d.prepare(
    `INSERT INTO push_messages (date, title, body, sent_at, read) VALUES (?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    ins.run(r.date, `盘后速递 · ${r.date}`, `内容 ${r.date}`, FIXED_NOW, r.read);
  }
}

/** 六套夹具数据（empty 特殊：不建 v8，直接从 0 首跑 v1..v9） */
export function seedFixture(d: Database.Database, kind: Exclude<FixtureKind, "empty">): void {
  seedCommon(d);
  switch (kind) {
    case "normal":
      seedPush(d, [{ date: "2026-12-18", read: 1 }]);
      break;
    case "null-columns": {
      // 旧列/新增列 NULL：证明迁移不虚造、不回填
      d.prepare(
        `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at, adj_factor, qfq_price, amount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
      ).run("SZ000651", "2026-12-18", 42.0, 43.0, 41.8, 42.5, 80000, "fixture", FIXED_NOW);
      d.prepare(
        `INSERT INTO stock_meta (code, name, list_date, is_st, note, expense_ratio, tracking_error)
         VALUES (?, ?, ?, ?, NULL, NULL, NULL)`,
      ).run("BJ430047", "诺思兰德", "2021-01-01", 1);
      d.prepare(
        `INSERT INTO strategies (name, enabled, params_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run("alpha_null", 1, null, FIXED_NOW, FIXED_NOW);
      d.prepare(
        `INSERT INTO strategies (name, enabled, params_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run("alpha_bad", 1, "{bad json", FIXED_NOW, FIXED_NOW);
      d.prepare(
        `INSERT INTO signal_tracker
           (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
            risk_downgraded, status, t1_return, t1_date, t5_return, t5_date, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 1, 0, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      ).run("SH510500", "ma_cross", "2026-12-19", "buy", "tracking", FIXED_NOW, FIXED_NOW);
      seedPush(d, [{ date: "2026-12-18", read: 1 }]);
      break;
    }
    case "same-day-duplicates": {
      // scan_results 无唯一约束：同日同策略同代码重复行必须原样保留
      d.prepare(
        `INSERT INTO scan_results (date, strategy, code, signal_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run("2026-12-18", "ma_cross", "SH510500", JSON.stringify({ type: "buy", dup: true }), FIXED_NOW);
      d.prepare(
        `INSERT INTO scan_results (date, strategy, code, signal_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run("2026-12-18", "breakout", "SZ000651", JSON.stringify({ type: "buy", dup: true }), FIXED_NOW);
      // 同日同代码不同策略：signal_tracker 唯一键允许
      d.prepare(
        `INSERT INTO signal_tracker
           (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
            risk_downgraded, status, t1_return, t1_date, t5_return, t5_date, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      ).run("SH510500", "breakout", "2026-12-18", "buy", 6.3, "tracking", FIXED_NOW, FIXED_NOW);
      // 同一标的多笔持仓（同日重复持仓行）允许
      d.prepare(
        `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run("SH510500", "中证500ETF", 500, 6.0, "2026-12-18", "加仓", FIXED_NOW, FIXED_NOW);
      seedPush(d, [{ date: "2026-12-18", read: 1 }]);
      break;
    }
    case "unread-notifications":
      seedPush(d, [
        { date: "2026-12-16", read: 1 },
        { date: "2026-12-17", read: 0 },
        { date: "2026-12-18", read: 0 },
      ]);
      break;
    case "positions-incomplete-tracking": {
      d.prepare(
        `INSERT INTO signal_tracker
           (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
            risk_downgraded, status, t1_return, t1_date, t5_return, t5_date, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      ).run("SZ000651", "ma_cross", "2026-12-18", "buy", 42.5, "tracking", FIXED_NOW, FIXED_NOW);
      seedPush(d, [{ date: "2026-12-18", read: 1 }]);
      break;
    }
  }
}

/** 构造并初始化一套夹具库；返回临时目录（调用方负责 removeTempDb） */
export function prepareFixture(kind: FixtureKind): TempDb {
  const t = makeTempDb(`mig-v9-${kind}-`);
  if (kind === "empty") {
    // 真正的空库：0 表、user_version=0
    const d = openDbFile(t.file);
    d.close();
    return t;
  }
  buildV8(t.file, (d) => seedFixture(d, kind));
  return t;
}

// ---------------------------------------------------------------------------
// 快照 / 摘要 / 完整性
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

/** 既有表 + 其索引/触发器的结构快照（v9 必须零变化） */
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

/** 唯一索引的列组合（含自动索引与部分索引） */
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
