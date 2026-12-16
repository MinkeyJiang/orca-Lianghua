import type Database from "better-sqlite3";

/**
 * 轻量版本化迁移（基于 PRAGMA user_version）。
 *
 * 设计约定：
 * - 每个迁移步骤一个编号，从小到大依次执行；
 * - user_version 记录已应用到的最新版本号，低于目标版本才执行对应步骤；
 * - 所有语句使用 IF NOT EXISTS / 幂等写法，重复执行（服务重启、多开）不报错、不重复变更；
 * - 迁移在 openDb() 内自动执行，调用方无感。
 */

/** 当前 schema 目标版本（新增迁移时递增，并在 MIGRATIONS 追加对应步骤） */
export const TARGET_SCHEMA_VERSION = 3;

type MigrationStep = {
  version: number;
  name: string;
  up: (d: Database.Database) => void;
};

/** v1：初始 3 表结构（positions / watchlist / kline_day），自 db.ts 迁移逻辑拆入 */
const v1: MigrationStep = {
  version: 1,
  name: "init-3-tables",
  up: (d) => {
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
  },
};

/**
 * v2：kline_day 增加复权因子两列（批1a）。
 * - adj_factor REAL：后复权因子（当日收盘价 × adj_factor = 后复权价；上市首日归一为 1）。
 * - qfq_price REAL：预计算的前复权价（可选缓存；为 NULL 时由 adj_factor 现算）。
 * 均可空，旧行不受影响；重跑不重复加列（先查表结构）。
 */
const v2: MigrationStep = {
  version: 2,
  name: "kline-day-adjust-columns",
  up: (d) => {
    const cols = (
      d.prepare(`PRAGMA table_info(kline_day)`).all() as { name: string }[]
    ).map((c) => c.name);
    if (!cols.includes("adj_factor")) {
      d.exec(`ALTER TABLE kline_day ADD COLUMN adj_factor REAL;`);
    }
    if (!cols.includes("qfq_price")) {
      d.exec(`ALTER TABLE kline_day ADD COLUMN qfq_price REAL;`);
    }
  },
};

/**
 * v3：盘后全市场扫描流水线（v2阶段2批2a）。
 * - stock_meta：全市场元数据（代码主键 / 名称 / 上市日 / ST 标记）；
 *   本批由 AKSHARE_META_FILE fixture 注入，批2c 接侧车真实数据。
 * - scan_results：扫描信号结果（date+strategy+code 幂等重跑：先删后插该 date）。
 */
const v3: MigrationStep = {
  version: 3,
  name: "scan-pipeline-tables",
  up: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS stock_meta (
        code      TEXT PRIMARY KEY,
        name      TEXT,
        list_date TEXT,
        is_st     INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS scan_results (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        date        TEXT NOT NULL,
        strategy    TEXT NOT NULL,
        code        TEXT NOT NULL,
        signal_json TEXT NOT NULL,
        created_at  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_scan_results_date_strategy
        ON scan_results (date, strategy);
    `);
  },
};

/** 按版本号升序排列的迁移步骤 */
const MIGRATIONS: MigrationStep[] = [v1, v2, v3];

/**
 * 执行迁移：从 user_version 逐级推进到 TARGET_SCHEMA_VERSION。
 * 幂等：重复调用（重复启动）时 user_version 已达目标，直接跳过，不报错不重复变更。
 */
export function runMigrations(d: Database.Database): void {
  const current = Number(d.pragma("user_version", { simple: true }) ?? 0);
  for (const step of MIGRATIONS) {
    if (current >= step.version) continue;
    step.up(d);
    d.pragma(`user_version = ${step.version}`);
  }
}
