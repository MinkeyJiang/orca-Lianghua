/**
 * S1-T05-C · source-gated 取数网关 共用夹具（非测试文件；不匹配 tests/*.test.ts glob）
 * ================================
 * 全部夹具在 os.tmpdir() / :memory: 下，不触碰 data/ 生产库。
 * 库结构由真迁移 v1..v11 生成（hermetic：runMigrations 到 11），不复制生产库。
 */

import Database from "better-sqlite3";
import { runMigrations } from "../src/server/migrations.ts";

export const FIXED_NOW_MS = Date.parse("2026-12-18T15:30:00+08:00"); // 交易日 15:30 后
export const FIXED_NOW = "2026-12-18T15:30:00+08:00";

/** 夹具日历：2026-12-18（周五）交易日；2026-12-25（周五）休市；周末休市 */
export function fixtureCalendar(d: string): { available: boolean; trading: boolean | null } {
  if (d === "2026-12-25") return { available: true, trading: false };
  const day = new Date(`${d}T00:00:00Z`).getUTCDay();
  if (day === 0 || day === 6) return { available: true, trading: false };
  return { available: true, trading: true };
}

export function freshDb(): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

/** 取 v11 legacy 种子里某 (provider, domain) 行的 sourceId */
export function seedIdOf(db: Database.Database, provider: string, domain: string): number {
  const row = db
    .prepare("SELECT id FROM source_registry WHERE provider = ? AND domain = ?")
    .get(provider, domain) as { id: number } | undefined;
  if (!row) throw new Error(`v11 种子缺 ${provider}/${domain}——迁移未含该登记行`);
  return row.id;
}

/** 把某登记行预算改为指定值（测试预算口径用） */
export function setBudget(db: Database.Database, sourceId: number, budgetMs: number | null): void {
  db.prepare("UPDATE source_registry SET budget_ms = ? WHERE id = ?").run(budgetMs, sourceId);
}
