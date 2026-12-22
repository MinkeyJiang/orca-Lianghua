import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { runMigrations } from "./migrations.js";

let db: Database.Database | null = null;
let dbFile: string | null = null;

export type DbOptions = {
  /** Directory that holds the SQLite file. */
  dir?: string;
  /** Explicit file path; ":memory:" for tests. */
  file?: string;
};

/**
 * Open (and initialize) the SQLite database.
 * Default location: <repo>/data/dashboard.db
 */
export function openDb(opts: DbOptions = {}): Database.Database {
  if (db) return db;
  let file: string;
  if (opts.file) {
    file = opts.file;
  } else {
    // Q2：DB_DIR 环境变量优先（verify-playwright 隔离库用；生产不设该变量，回退现状）
    const dir = opts.dir ?? process.env.DB_DIR ?? path.resolve(process.cwd(), "data");
    fs.mkdirSync(dir, { recursive: true });
    file = path.join(dir, "dashboard.db");
  }
  const d = new Database(file);
  d.pragma("journal_mode = WAL");
  d.pragma("foreign_keys = ON");
  migrate(d);
  db = d;
  dbFile = file;
  return d;
}

export function getDb(): Database.Database {
  if (!db) throw new Error("database not opened; call openDb() first");
  return db;
}

export function dbPath(): string | null {
  return dbFile;
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
    dbFile = null;
    // T05-C：丢弃取数网关共享实例（旧连接不可复用；防悬挂句柄）
    try {
      // 动态绕行避免循环依赖（db ←→ gateway）
      void import("./gateway/sourceGateway.js").then((m) => m.gatewayOnDbClose()).catch(() => {});
    } catch {
      // 通知失败不影响关库
    }
  }
}

function migrate(d: Database.Database): void {
  // 版本化迁移已拆至 migrations.ts（PRAGMA user_version），此处只做入口调用。
  runMigrations(d);
}
