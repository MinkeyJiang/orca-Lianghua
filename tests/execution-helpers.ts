/**
 * S2-T07 · 统一撮合引擎 共用夹具（非测试文件；不匹配 tests/*.test.ts glob）
 * ================================
 * 全部库在 os.tmpdir() / :memory: 下新建，hermetic（隔离数据库、固定时钟、无网络）。
 * 黄金账本用合成 K 线（10 元开盘等），绝不依赖 13 只 W3 池标的的真实 kline_day 数据
 * （批0-1：14 只中仅 SH510300 有真实 K 线，其余 13 只数据面为空——引擎验收以合成夹具为准）。
 *
 * ★ 契约点（任务书 §2.3）：cost_rule / rules_version 为 append-only 表——
 * 夹具造新版本行一律 INSERT（新 id），绝不 UPDATE/DELETE（DB 触发器 RAISE(ABORT) 拒绝）。
 */

import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMigrations } from "../src/server/migrations.ts";
import type { KlineRow } from "../src/shared/types.ts";

export const FIXED_NOW = "2026-12-24T10:00:00.000Z";

export function sha256Hex(v: unknown): string {
  return crypto.createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex");
}

export interface TempDb {
  dir: string;
  file: string;
}

export function makeTempDb(prefix: string): TempDb {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, file: path.join(dir, "fixture.db") };
}

export function openDbFile(file: string): Database.Database {
  const d = new Database(file);
  d.pragma("journal_mode = WAL");
  d.pragma("foreign_keys = ON");
  return d;
}

export function removeTempDb(t: { dir?: string; file: string }): void {
  try {
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(t.file + suffix, { force: true });
    if (t.dir) fs.rmSync(t.dir, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响断言 */
  }
}

/** 全迁移内存库（v1..TARGET），带 etf-w3 / stock-default cost_rule 种子 id 与 rules_version 种子 id。 */
export function freshMigratedDb(): Database.Database {
  const d = new Database(":memory:");
  d.pragma("foreign_keys = ON");
  runMigrations(d);
  return d;
}

export function seededCostRuleId(db: Database.Database, provider: "etf-w3" | "stock-default"): number {
  const r = db.prepare(`SELECT id FROM cost_rule WHERE provider = ?`).get(provider) as { id: number };
  return Number(r.id);
}

export function seededRulesVersionId(db: Database.Database): number {
  const r = db.prepare(`SELECT id FROM rules_version ORDER BY id LIMIT 1`).get() as { id: number };
  return Number(r.id);
}

/** append-only 合规造行：INSERT 新 cost_rule 版本（新 id）。 */
export function insertCostRule(
  db: Database.Database,
  o: {
    provider: string;
    commissionRate?: number;
    minCommission?: number;
    stampTaxRate?: number;
    slippageRate?: number;
    etfFirstLot?: number;
    stockFirstLot?: number;
    now?: string;
  },
): number {
  const r = db
    .prepare(
      `INSERT INTO cost_rule
         (provider, commission_rate, min_commission, stamp_tax_rate, slippage_rate, etf_first_lot, stock_first_lot, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      o.provider,
      o.commissionRate ?? 0,
      o.minCommission ?? 0,
      o.stampTaxRate ?? 0,
      o.slippageRate ?? 0.002,
      o.etfFirstLot ?? 200,
      o.stockFirstLot ?? 200,
      o.now ?? FIXED_NOW,
    );
  return Number(r.lastInsertRowid);
}

/** append-only 合规造行：INSERT 新 rules_version（新 id）。 */
export function insertRulesVersion(db: Database.Database, versionTag: string, canonicalJson: string, digest?: string): number {
  const r = db
    .prepare(`INSERT INTO rules_version (version_tag, canonical_rules_json, digest, created_at) VALUES (?, ?, ?, ?)`)
    .run(versionTag, canonicalJson, digest ?? sha256Hex(canonicalJson), FIXED_NOW);
  return Number(r.lastInsertRowid);
}

/** 造 strategy_revision 行（T02 registry 语义的锁定快照）；同键已存在则返回既有 id。 */
export function seedRevision(
  db: Database.Database,
  o: { name?: string; paramsVersion?: number; paramsJson?: string; status?: string; now?: string } = {},
): number {
  const name = o.name ?? "ma_cross";
  const pv = o.paramsVersion ?? 1;
  const existing = db.prepare(`SELECT id FROM strategy_revision WHERE name = ? AND params_version = ?`).get(name, pv) as { id: number } | undefined;
  if (existing) return Number(existing.id);
  const r = db
    .prepare(
      `INSERT INTO strategy_revision
         (name, strategy_version, params_version, params_json, status, source, legacy, created_at, imported_at)
       VALUES (?, 'v1', ?, ?, ?, 'registry', 0, ?, ?)`,
    )
    .run(o.name ?? "ma_cross", o.paramsVersion ?? 1, o.paramsJson ?? '{"fast":2,"slow":3}', o.status ?? "active", o.now ?? FIXED_NOW, o.now ?? FIXED_NOW);
  return Number(r.lastInsertRowid);
}

/** 造 snapshot 头行（A07 snapshotId 存在性校验用；仅头行即可，快照缺口属预期不阻断）。 */
export function seedSnapshot(db: Database.Database, snapshotId: string, asOf = "2026-03-01"): void {
  db.prepare(
    `INSERT INTO snapshot (snapshot_id, as_of, decision_at, universe_id, digest, created_at)
     VALUES (?, ?, '2026-03-01T15:00:00+08:00', 'scan', 'dg-fixture', ?)`,
  ).run(snapshotId, asOf, FIXED_NOW);
}

/** 写合成 K 线进 kline_day（hermetic；qfq 不设=原价口径）。 */
export function insertKlines(db: Database.Database, rows: KlineRow[]): void {
  const ins = db.prepare(
    `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'fixture', ?)`,
  );
  const tx = db.transaction(() => {
    for (const r of rows) ins.run(r.code, r.date, r.open, r.high, r.low, r.close, r.volume ?? 10000, r.updatedAt);
  });
  tx();
}

/** 单日 K 线构造（hermetic 合成）。 */
export function day(
  code: string,
  date: string,
  o: { open?: number; high?: number; low?: number; close?: number } = {},
): KlineRow {
  const open = o.open ?? 10;
  return {
    code,
    date,
    open,
    high: o.high ?? open,
    low: o.low ?? open,
    close: o.close ?? open,
    volume: 10000,
    source: "fixture",
    updatedAt: FIXED_NOW,
  };
}

/** 连续 n 天 flat 价（YYYY-MM-DD 连续日历日；测试用与交易日历无关）。 */
export function flatDays(code: string, start: string, n: number, price = 10): KlineRow[] {
  const out: KlineRow[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  for (let i = 0; i < n; i++) {
    const date = new Date(d.getTime() + i * 86400000).toISOString().slice(0, 10);
    out.push(day(code, date, { open: price, high: price, low: price, close: price }));
  }
  return out;
}
