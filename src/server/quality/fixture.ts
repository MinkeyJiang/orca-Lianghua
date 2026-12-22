/**
 * S1-T05-B · 内存夹具：v11 契约表内联 schema（仅供单测与 hermetic 演示）
 * =====================================================
 * 列定义严格按任务书「共享契约」第 1 节；A worker 的 v11 迁移是落库正本，
 * 本夹具用于引擎单测（不依赖 A 的迁移合入，零等待并行）。
 * 表名/列名/枚举值与契约逐字一致，集成时引擎 SQL 不用改。
 *
 * 引擎设计约束：引擎函数一律接收 db 句柄 + 显式依赖（fetch 注入、时钟注入、
 * 日历注入），不 import 全局 getDb()，不外呼——hermetic（12：隔离数据库、
 * 无网络夹具、固定时钟）。
 */

import type Database from "better-sqlite3";

/** v11 契约表内联 DDL（与任务书第 1 节逐字对齐；UNIQUE(provider,domain,adapter_version)） */
export const V11_CONTRACT_DDL = `
CREATE TABLE IF NOT EXISTS source_registry (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  provider           TEXT    NOT NULL,
  upstream_family    TEXT    NOT NULL,
  domain             TEXT    NOT NULL,
  asset_class        TEXT,
  region             TEXT,
  adapter_version    TEXT    NOT NULL,
  unit_mapping       TEXT,
  timezone           TEXT,
  expected_update_at TEXT,
  budget_ms          INTEGER,
  entitlement_id     TEXT,
  entitlement_status TEXT,
  purpose            TEXT,
  status             TEXT,
  UNIQUE(provider, domain, adapter_version)
);

CREATE TABLE IF NOT EXISTS raw_revision (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id       INTEGER NOT NULL REFERENCES source_registry(id),
  instrument_id   TEXT    NOT NULL,
  domain          TEXT    NOT NULL,
  event_at        TEXT,
  published_at    TEXT,
  ingested_at     TEXT    NOT NULL,
  response_digest TEXT,
  payload         TEXT,
  request_ms      INTEGER,
  license_version TEXT,
  unit_raw        TEXT
);

CREATE TABLE IF NOT EXISTS clean_revision (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_id            INTEGER NOT NULL REFERENCES raw_revision(id),
  transform_version TEXT    NOT NULL,
  unit_std          TEXT,
  payload_std       TEXT,
  business_checks   TEXT,
  isolated          INTEGER NOT NULL DEFAULT 0,
  isolation_reason  TEXT
);

CREATE TABLE IF NOT EXISTS conflict (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  domain        TEXT    NOT NULL,
  instrument_id TEXT    NOT NULL,
  event_at      TEXT    NOT NULL,
  candidates    TEXT    NOT NULL,
  tolerance     TEXT    NOT NULL,
  delta         TEXT    NOT NULL,
  status        TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','waived')),
  resolution    TEXT,
  created_at    TEXT    NOT NULL,
  resolved_at   TEXT
);

CREATE TABLE IF NOT EXISTS source_check_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id  INTEGER NOT NULL REFERENCES source_registry(id),
  checked_at TEXT    NOT NULL,
  check_type TEXT    NOT NULL CHECK (check_type IN ('accessible','parseable','fresh','quality')),
  result     TEXT    NOT NULL CHECK (result IN ('pass','fail','unknown')),
  detail     TEXT,
  latency_ms INTEGER
);
`;

/** 建夹具库（幂等；已存在则跳过——迁移夹具可先建） */
export function ensureQualityFixtureTables(db: Database.Database): void {
  db.exec(V11_CONTRACT_DDL);
}

/** 注册一个源，返回 sourceId（夹具便捷方法） */
export function seedSource(
  db: Database.Database,
  s: Partial<{
    provider: string;
    family: string;
    domain: string;
    adapterVersion: string;
    expectedUpdateAt: string | null;
    entitlementStatus: string | null;
    budgetMs: number | null;
    timezone: string | null;
  }>,
): number {
  const info = db
    .prepare(
      `INSERT INTO source_registry
         (provider, upstream_family, domain, adapter_version, expected_update_at,
          entitlement_status, budget_ms, timezone, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`,
    )
    .run(
      s.provider ?? "stub",
      s.family ?? "fam-default",
      s.domain ?? "close_ohlc",
      s.adapterVersion ?? "1.0.0",
      s.expectedUpdateAt ?? null,
      s.entitlementStatus ?? "active",
      s.budgetMs ?? null,
      s.timezone ?? "Asia/Shanghai",
    );
  return Number(info.lastInsertRowid);
}
