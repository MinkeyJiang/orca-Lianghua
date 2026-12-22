/**
 * v9 回退脚本 / 还原副本验证（T03-D）
 * ================================
 * 用途：在**副本**上验证 v9 迁移可还原、可增量重放，并留逐表证据。
 * 绝不写生产库：脚本拒绝仓库 data/ 目录内的库路径；演练模式全程 os.tmpdir()。
 *
 * 验证三件事：
 * 1) 迁移前备份（v8）自身 integrity_check / foreign_key_check 通过；
 * 2) 备份与迁移后 v9 库的既有九表：结构摘要、逐行内容摘要、行数、主键范围、
 *    关键合计（持仓数量/成本、K 线金额、跟踪收益、未读数等）完全一致 ——
 *    证明 v9 只增不改、物理还原不丢旧数据；
 * 3) 备份 → 重放 v1..v9 得到的副本，与迁移后 v9 库：全部表结构与内容一致 ——
 *    证明迁移后增量可回放；不可回放时脚本非零退出，按 07/12 要求禁止只改版本号
 *    或直接恢复旧副本。
 *
 * 用法：
 *   # 隔离库演练（自动构造 v8 夹具 → 备份 → 迁移 → 还原/重放比对 → 证据 JSON）
 *   npx tsx scripts/migration-v9-rollback.ts --drill
 *
 *   # 对已有副本做还原验证（两个参数都必须是副本绝对路径）
 *   npx tsx scripts/migration-v9-rollback.ts \
 *     --v9 /tmp/copy-after-v9.db --backup /tmp/copy-before-v9.db
 *
 * 选项：--out <json>（证据输出，缺省 scratch/migration-v9-rollback-evidence.json）
 *       --work-dir <dir>（重放工作目录，缺省新建临时目录）
 *       --keep（演练保留临时目录，便于人工核查）
 */

import Database from "better-sqlite3";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runMigrations, TARGET_SCHEMA_VERSION } from "../src/server/migrations.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const OLD_TABLES = [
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

const V9_TABLES = [
  "strategy_revision",
  "job",
  "signal_event",
  "decision",
  "exit_obligation",
  "outbox",
] as const;

const ALL_TABLES = [...OLD_TABLES, ...V9_TABLES] as const;

/** 关键合计（逐表口径写在证据里，便于人工复核金额/数量/未读数） */
const SUMS: Record<string, Record<string, string>> = {
  positions: { quantity: "SUM(quantity)", cost_value: "SUM(quantity * cost_price)" },
  kline_day: { close: "SUM(close)", amount: "SUM(amount)" },
  signal_tracker: { t1_return: "SUM(t1_return)", t5_return: "SUM(t5_return)" },
  push_messages: { unread: "SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END)" },
  scan_results: {},
  watchlist: {},
  stock_meta: {},
  strategies: {},
  risk_rules: {},
  job: { planned: "SUM(count_planned)", evaluated: "SUM(count_evaluated)", signals: "SUM(count_signals)" },
  signal_event: {},
  decision: { allowed: "SUM(allowed)" },
  exit_obligation: {},
  outbox: { attempts: "SUM(attempts)" },
  strategy_revision: { legacy: "SUM(legacy)" },
};

/**
 * 重放比对忽略列：imported_at 是“迁移事实时间”，重放必然晚于首次迁移，
 * 不是业务数据；排除它才能比较迁移生成内容的等价性（其余列全比）。
 */
const REPLAY_IGNORE_COLUMNS: Record<string, string[]> = {
  strategy_revision: ["imported_at"],
};

interface TableStat {
  count: number;
  rowidMin: number | null;
  rowidMax: number | null;
  sums: Record<string, number | null>;
  contentDigest: string;
  contentDigestForReplay: string;
}

interface DbEvidence {
  label: string;
  userVersion: number;
  integrityCheck: string;
  foreignKeyViolations: unknown[];
  schemaDigest: string;
  tables: Record<string, TableStat | { missing: true }>;
  oldSchemaDigest: string;
}

function sha256(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function tableExists(d: Database.Database, table: string): boolean {
  return !!d
    .prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
}

function schemaRows(d: Database.Database, filter?: readonly string[]) {
  const rows = d
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
    )
    .all() as { type: string; name: string; tbl_name: string; sql: string | null }[];
  if (!filter) return rows;
  const names = new Set(filter);
  return rows.filter((r) => names.has(r.tbl_name));
}

function contentDigest(d: Database.Database, table: string, ignore: string[] = []): string {
  const cols = (d.pragma(`table_info("${table}")`) as { name: string }[])
    .map((c) => c.name)
    .filter((c) => !ignore.includes(c));
  const rows = d
    .prepare(`SELECT ${cols.map((c) => `"${c}"`).join(", ")} FROM "${table}" ORDER BY rowid`)
    .all();
  return sha256(rows);
}

function tableStat(d: Database.Database, table: string): TableStat | { missing: true } {
  if (!tableExists(d, table)) return { missing: true };
  const count = Number((d.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n);
  const range = d
    .prepare(`SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM "${table}"`)
    .get() as { lo: number | null; hi: number | null };
  const sums: Record<string, number | null> = {};
  for (const [key, expr] of Object.entries(SUMS[table] ?? {})) {
    const row = d.prepare(`SELECT ${expr} AS v FROM "${table}"`).get() as { v: number | null };
    sums[key] = row.v == null ? null : Number(row.v);
  }
  return {
    count,
    rowidMin: range.lo == null ? null : Number(range.lo),
    rowidMax: range.hi == null ? null : Number(range.hi),
    sums,
    contentDigest: contentDigest(d, table),
    contentDigestForReplay: contentDigest(d, table, REPLAY_IGNORE_COLUMNS[table] ?? []),
  };
}

function inspectDb(file: string, label: string): DbEvidence {
  const d = new Database(file, { readonly: true });
  try {
    d.pragma("foreign_keys = ON");
    const integrity = (d.pragma("integrity_check") as { integrity_check: string }[])
      .map((r) => r.integrity_check)
      .join("; ");
    const tables: DbEvidence["tables"] = {};
    for (const t of ALL_TABLES) tables[t] = tableStat(d, t);
    return {
      label,
      userVersion: Number(d.pragma("user_version", { simple: true })),
      integrityCheck: integrity,
      foreignKeyViolations: d.pragma("foreign_key_check") as unknown[],
      schemaDigest: sha256(schemaRows(d)),
      tables,
      oldSchemaDigest: sha256(schemaRows(d, OLD_TABLES)),
    };
  } finally {
    d.close();
  }
}

function assertIsolatedPath(file: string, what: string): string {
  const abs = path.resolve(file);
  const repoData = path.join(ROOT, "data") + path.sep;
  const looksLikeProductionLayout =
    path.basename(abs) === "dashboard.db" && path.basename(path.dirname(abs)) === "data";
  if (abs === path.join(ROOT, "data", "dashboard.db") || abs.startsWith(repoData) || looksLikeProductionLayout) {
    throw new Error(`${what} 不得指向仓库 data/ 生产库：${abs}`);
  }
  return abs;
}

function copyFile(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function vacuumInto(srcFile: string, destFile: string): void {
  fs.rmSync(destFile, { force: true });
  const d = new Database(srcFile);
  try {
    d.exec(`VACUUM INTO '${destFile.replace(/'/g, "''")}'`);
  } finally {
    d.close();
  }
}

function migrateCopy(v8File: string, destFile: string): void {
  copyFile(v8File, destFile);
  const d = new Database(destFile);
  try {
    d.pragma("foreign_keys = ON");
    runMigrations(d);
    if (Number(d.pragma("user_version", { simple: true })) !== TARGET_SCHEMA_VERSION) {
      throw new Error(`迁移后 user_version 不是 ${TARGET_SCHEMA_VERSION}`);
    }
  } finally {
    d.close();
  }
}

function compareMap(
  left: DbEvidence,
  right: DbEvidence,
  tables: readonly string[],
  mode: "content" | "replay",
): Record<string, boolean> {
  const statOf = (ev: DbEvidence, table: string): TableStat | undefined => {
    const s = ev.tables[table];
    return s && !("missing" in s) ? s : undefined;
  };
  const out: Record<string, boolean> = {};
  for (const t of tables) {
    out[t] =
      mode === "content"
        ? statOf(left, t)?.contentDigest === statOf(right, t)?.contentDigest
        : statOf(left, t)?.contentDigestForReplay === statOf(right, t)?.contentDigestForReplay;
  }
  return out;
}

function printTableSummary(ev: DbEvidence): void {
  console.log(`[rollback] ${ev.label}: user_version=${ev.userVersion} integrity=${ev.integrityCheck} fk_violations=${ev.foreignKeyViolations.length}`);
  for (const t of ALL_TABLES) {
    const s = ev.tables[t];
    if (!s || "missing" in s) {
      console.log(`[rollback]   ${t}: MISSING`);
      continue;
    }
    const sums = Object.entries(s.sums)
      .map(([k, v]) => `${k}=${v == null ? "null" : v}`)
      .join(",");
    console.log(
      `[rollback]   ${t}: rows=${s.count} rowid=${s.rowidMin ?? "-"}..${s.rowidMax ?? "-"}${sums ? ` sums[${sums}]` : ""}`,
    );
  }
}

interface CheckResult {
  [key: string]: boolean | string | number;
}

function runVerification(opts: {
  v9File: string;
  backupFile: string;
  workDir: string;
  evidenceOut: string;
  drill: boolean;
  fixture?: string;
}): boolean {
  console.log(`[rollback] v9=${opts.v9File}`);
  console.log(`[rollback] backup(v8)=${opts.backupFile}`);
  console.log(`[rollback] work_dir=${opts.workDir}`);

  const backup = inspectDb(opts.backupFile, "backup-v8");
  const v9 = inspectDb(opts.v9File, "v9");
  printTableSummary(backup);
  printTableSummary(v9);

  // 1) 备份自身健康 + 版本
  const backupChecks = {
    backupUserVersion8: backup.userVersion === 8,
    backupIntegrityOk: backup.integrityCheck === "ok",
    backupNoFkViolations: backup.foreignKeyViolations.length === 0,
  };

  // 2) 备份 vs v9：旧表结构/内容逐表一致（v9 只增不改）
  const oldSchemaEqual = backup.oldSchemaDigest === v9.oldSchemaDigest;
  const oldContent = compareMap(backup, v9, OLD_TABLES, "content");
  const oldCountsEqual = OLD_TABLES.every(
    (t) =>
      !("missing" in (backup.tables[t] ?? { missing: true })) &&
      !("missing" in (v9.tables[t] ?? { missing: true })) &&
      (backup.tables[t] as TableStat).count === (v9.tables[t] as TableStat).count &&
      JSON.stringify((backup.tables[t] as TableStat).sums) === JSON.stringify((v9.tables[t] as TableStat).sums) &&
      (backup.tables[t] as TableStat).rowidMin === (v9.tables[t] as TableStat).rowidMin &&
      (backup.tables[t] as TableStat).rowidMax === (v9.tables[t] as TableStat).rowidMax,
  );

  // 3) 还原副本 + 增量重放：备份 → v9，再与迁移后 v9 全表比对
  const replayFile = path.join(opts.workDir, "restored-replay.db");
  copyFile(opts.backupFile, replayFile);
  const replayDb = new Database(replayFile);
  try {
    replayDb.pragma("foreign_keys = ON");
    runMigrations(replayDb);
  } finally {
    replayDb.close();
  }
  const replay = inspectDb(replayFile, "restored-replay");
  const replaySchemaEqual = replay.schemaDigest === v9.schemaDigest;
  const replayContent = compareMap(v9, replay, ALL_TABLES, "replay");

  const checks: CheckResult = {
    ...backupChecks,
    v9UserVersion9: v9.userVersion === TARGET_SCHEMA_VERSION,
    v9IntegrityOk: v9.integrityCheck === "ok",
    v9NoFkViolations: v9.foreignKeyViolations.length === 0,
    replayUserVersion9: replay.userVersion === TARGET_SCHEMA_VERSION,
    replayIntegrityOk: replay.integrityCheck === "ok",
    replayNoFkViolations: replay.foreignKeyViolations.length === 0,
    oldSchemaEqual,
    oldCountsEqual,
    oldContentEqual: Object.values(oldContent).every(Boolean),
    replaySchemaEqual,
    replayContentEqual: Object.values(replayContent).every(Boolean),
  };
  const pass = Object.values(checks).every((v) => v === true);

  const evidence = {
    task: "S0-T03D v9 回退/还原副本验证",
    generatedAt: new Date().toISOString(),
    mode: opts.drill ? "drill-isolated" : "external-copies",
    fixture: opts.fixture ?? null,
    targetSchemaVersion: TARGET_SCHEMA_VERSION,
    inputs: {
      v9: opts.v9File,
      backupV8: opts.backupFile,
      restoredReplay: replayFile,
    },
    note:
      "既有九表对比包含结构摘要/逐行内容摘要/行数/主键范围/关键合计；重放对比全表结构与内容，" +
      "仅忽略 strategy_revision.imported_at（迁移事实时间，非业务数据）。不可回放时 result=fail，禁止恢复旧副本。",
    checks,
    perTable: {
      oldContentEqual: oldContent,
      replayContentEqual: replayContent,
    },
    backup,
    v9,
    replay,
    result: pass ? "pass" : "fail",
  };
  fs.mkdirSync(path.dirname(opts.evidenceOut), { recursive: true });
  fs.writeFileSync(opts.evidenceOut, JSON.stringify(evidence, null, 2), "utf8");
  console.log(`[rollback] checks=${JSON.stringify(checks)}`);
  console.log(`[rollback] evidence=${opts.evidenceOut}`);
  console.log(`[rollback] RESULT=${evidence.result.toUpperCase()}`);
  return pass;
}

// ---------------------------------------------------------------------------
// 演练：隔离库构造 v8 夹具 → 一致性备份 → 迁移副本 → 还原/重放比对
// ---------------------------------------------------------------------------

function createDrillV8(file: string): void {
  const d = new Database(file);
  try {
    d.pragma("foreign_keys = ON");
    runMigrations(d, { targetVersion: 8 });
    const ts = "2026-12-18T08:00:00.000Z";
    d.prepare(
      `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
       VALUES ('SH510500','中证500ETF',10000,6.2,'2026-12-01','底仓',?,?),
              ('HK00700','腾讯控股',200,320,NULL,'港股',?,?)`,
    ).run(ts, ts, ts, ts);
    d.prepare(`INSERT INTO watchlist (code, name, created_at) VALUES ('SZ000651','格力电器',?)`).run(ts);
    d.prepare(
      `INSERT INTO kline_day (code,date,open,high,low,close,volume,source,updated_at,adj_factor,qfq_price,amount)
       VALUES ('SH510500','2026-12-17',6.15,6.3,6.1,6.25,120000,'fixture',?,1.0,6.25,750000),
              ('SH510500','2026-12-18',6.25,6.32,6.2,6.3,90000,'fixture',?,1.0,6.3,567000)`,
    ).run(ts, ts);
    d.prepare(
      `INSERT INTO stock_meta (code,name,list_date,is_st,note,expense_ratio,tracking_error)
       VALUES ('SH510500','中证500ETF','2013-03-15',0,'拆分口径已核',0.005,0.0012),
              ('SZ000651','格力电器','1996-11-18',0,NULL,NULL,NULL)`,
    ).run();
    d.prepare(
      `INSERT INTO scan_results (date,strategy,code,signal_json,created_at)
       VALUES ('2026-12-18','ma_cross','SH510500',?,?),
              ('2026-12-18','breakout','SZ000651',?,?)`,
    ).run(JSON.stringify({ type: "buy", reason: "均线金叉", close: 6.3 }), ts, JSON.stringify({ type: "buy", reason: "突破" }), ts);
    d.prepare(
      `INSERT INTO signal_tracker
         (code,strategy,signal_date,signal_type,trigger_price,trigger_price_missing,
          risk_downgraded,status,t1_return,t1_date,t5_return,t5_date,created_at,updated_at)
       VALUES ('SH510500','ma_cross','2026-12-18','buy',6.3,0,0,'tracking',NULL,NULL,NULL,NULL,?,?),
              ('SZ000651','breakout','2026-12-17','buy',42.5,0,0,'done',0.5,'2026-12-18',1.2,'2026-12-24',?,?)`,
    ).run(ts, ts, ts, ts);
    d.prepare(
      `INSERT INTO push_messages (date,title,body,sent_at,read)
       VALUES ('2026-12-17','盘后速递 · 2026-12-17','内容',?,1),
              ('2026-12-18','盘后速递 · 2026-12-18','内容',?,0)`,
    ).run(ts, ts);
    // 用户改参（不可定位种子版本） + 自定义 NULL 参数行
    d.prepare(`UPDATE strategies SET params_json=?, params_version=2 WHERE name='breakout'`).run(
      JSON.stringify({ lookback: 10, slow: 20 }),
    );
    d.prepare(
      `INSERT INTO strategies (name,enabled,params_json,created_at,updated_at) VALUES ('alpha_null',1,NULL,?,?)`,
    ).run(ts, ts);
  } finally {
    d.close();
  }
}

function drill(evidenceOut: string, keep: boolean): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mig-v9-rollback-"));
  try {
    const v8File = path.join(dir, "drill-v8.db");
    const backupFile = path.join(dir, "backup-v8.db");
    const v9File = path.join(dir, "after-v9.db");
    createDrillV8(v8File);
    vacuumInto(v8File, backupFile); // 一致性备份（包含已提交 WAL 内容）
    migrateCopy(v8File, v9File);
    return runVerification({
      v9File,
      backupFile,
      workDir: dir,
      evidenceOut,
      drill: true,
      fixture: "v8-normal+改参+NULL参数",
    });
  } finally {
    if (!keep) fs.rmSync(dir, { recursive: true, force: true });
    else console.log(`[rollback] kept work dir: ${dir}`);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): {
  drill: boolean;
  keep: boolean;
  v9?: string;
  backup?: string;
  out?: string;
  workDir?: string;
  help: boolean;
} {
  const out: ReturnType<typeof parseArgs> = { drill: false, keep: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--drill") out.drill = true;
    else if (a === "--keep") out.keep = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--v9") out.v9 = argv[++i];
    else if (a === "--backup") out.backup = argv[++i];
    else if (a === "--out") out.out = argv[++i];
    else if (a === "--work-dir") out.workDir = argv[++i];
    else throw new Error(`未知参数：${a}`);
  }
  return out;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "用法：npx tsx scripts/migration-v9-rollback.ts --drill [--out <json>] [--keep]\n" +
        "      npx tsx scripts/migration-v9-rollback.ts --v9 <副本.db> --backup <迁移前备份.db> [--out <json>] [--work-dir <dir>]",
    );
    return;
  }
  const evidenceOut = path.resolve(args.out ?? path.join(ROOT, "scratch", "migration-v9-rollback-evidence.json"));

  if (args.drill) {
    const pass = drill(evidenceOut, args.keep);
    process.exitCode = pass ? 0 : 1;
    return;
  }

  if (!args.v9 || !args.backup) {
    throw new Error("非演练模式必须提供 --v9 与 --backup（均为副本路径）");
  }
  const v9File = assertIsolatedPath(args.v9, "--v9");
  const backupFile = assertIsolatedPath(args.backup, "--backup");
  if (v9File === backupFile) throw new Error("--v9 与 --backup 必须是不同文件");
  const workDir = args.workDir
    ? assertIsolatedPath(args.workDir, "--work-dir")
    : fs.mkdtempSync(path.join(os.tmpdir(), "mig-v9-restore-"));
  fs.mkdirSync(workDir, { recursive: true });
  const pass = runVerification({
    v9File,
    backupFile,
    workDir,
    evidenceOut,
    drill: false,
  });
  if (!args.workDir) fs.rmSync(workDir, { recursive: true, force: true });
  process.exitCode = pass ? 0 : 1;
}

try {
  main();
} catch (e) {
  console.error(`[rollback] ERROR: ${(e as Error).message}`);
  process.exitCode = 1;
}
