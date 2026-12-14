import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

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
    const dir = opts.dir ?? path.resolve(process.cwd(), "data");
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
  }
}

function migrate(d: Database.Database): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS positions (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      code        TEXT    NOT NULL,
      name        TEXT    NOT NULL DEFAULT '',
      quantity    REAL    NOT NULL CHECK (quantity > 0),
      cost_price  REAL    NOT NULL CHECK (cost_price >= 0),
      buy_date    TEXT,
      note        TEXT,
      created_at  TEXT    NOT NULL,
      updated_at  TEXT    NOT NULL
    );

    CREATE TABLE IF NOT EXISTS watchlist (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      code       TEXT NOT NULL UNIQUE,
      name       TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kline_day (
      code       TEXT    NOT NULL,
      date       TEXT    NOT NULL,
      open       REAL    NOT NULL,
      high       REAL    NOT NULL,
      low        REAL    NOT NULL,
      close      REAL    NOT NULL,
      volume     REAL,
      source     TEXT,
      updated_at TEXT    NOT NULL,
      PRIMARY KEY (code, date)
    );
    CREATE INDEX IF NOT EXISTS idx_kline_day_date ON kline_day (code, date DESC);
  `);
}
