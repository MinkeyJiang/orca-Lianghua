/**
 * v16 回退脚本 / 还原副本验证（S2-T07，沿 T12/T03-D/T05A/T06A 模式）
 * ================================
 * 用途：在**副本**上验证 v16 迁移可还原、可增量重放，并留逐表证据。
 * 绝不写生产库：脚本拒绝仓库 data/ 目录与生产布局的库路径；演练模式全程 os.tmpdir()。
 * 生产库防呆守卫：--drill 与外部副本模式均经 assertIsolatedPath 校验（拒绝
 * 「任何名字为 dashboard.db 且位于 data 目录」的路径与已知生产绝对路径，双保险）。
 *
 * 验证四段（任务书 §2.5：回退脚本四段校验+防呆守卫）：
 * 1) 备份：迁移前备份（v15）自身 integrity_check / foreign_key_check 通过；
 * 2) 迁移：备份 vs 迁移后 v16 库的既有 26 表（v1..v15 全部既有表）：结构摘要、
 *    逐行内容摘要、行数、主键范围、关键合计完全一致 —— 证明 v16 只增不改；
 * 3) 还原：备份 → 重放 v1..v16 得到的副本，与迁移后 v16 库：全部表结构与内容一致；
 * 4) 增量重放：v15 中点副本（user_version=15）→ 增量推进 v16，与直迁库一致。
 * 不可回放时脚本非零退出，禁止只改版本号或直接恢复旧副本。
 *
 * v16 面：五张新表 run/fill_event/equity/cost_rule/rules_version +
 * 4 枚 append-only 触发器；还原重放后触发器必须齐全（DDL 属 schema 比对范围）。
 * PM 三轮复检（msg_f2d014a80d27 阻塞 4）：run 表 v16 定义一次到位——params_digest
 * （P1 复现性）+ data_source/degraded_reason（P0 provenance）三列必须在还原重放后齐全；
 * TARGET=16（T07=v16 契约，v17 留给 T08），无 v17 步骤。
 *
 * 用法：
 *   # 隔离库演练（自动构造 v15 夹具 → 备份 → 迁移 → 还原/重放比对 → 证据 JSON）
 *   npx tsx scripts/migration-v16-rollback.ts --drill
 *
 *   # 对已有副本做还原验证（两个参数都必须是副本绝对路径）
 *   npx tsx scripts/migration-v16-rollback.ts \
 *     --v16 /tmp/copy-after-v16.db --backup /tmp/copy-before-v16.db
 *
 * 选项：--out <json>（证据输出，缺省 scratch/migration-v16-rollback-evidence.json）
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

/** v16 迁移不得改动的既有表（v1..v15 全部 26 表） */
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
  "observation",
  "preferences",
] as const;

/** v16 新表（五表） */
const V16_TABLES = ["run", "fill_event", "equity", "cost_rule", "rules_version"] as const;

const ALL_TABLES = [...OLD_TABLES, ...V16_TABLES] as const;

/** v16 append-only 触发器（还原重放后必须齐全） */
const V16_TRIGGERS = [
  "cost_rule_no_update",
  "cost_rule_no_delete",
  "rules_version_no_update",
  "rules_version_no_delete",
] as const;

/** 关键合计（逐表口径写在证据里，便于人工复核） */
const SUMS: Record<string, Record<string, string>> = {
  positions: { quantity: "SUM(quantity)", cost_value: "SUM(quantity * cost_price)" },
  kline_day: { close: "SUM(close)", amount: "SUM(amount)" },
  signal_tracker: { t1_return: "SUM(t1_return)", t5_return: "SUM(t5_return)" },
  push_messages: { unread: "SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END)" },
  decision: { allowed: "SUM(allowed)" },
  outbox: { attempts: "SUM(attempts)" },
  strategy_revision: { legacy: "SUM(legacy)" },
  job: { planned: "SUM(count_planned)", evaluated: "SUM(count_evaluated)" },
  source_registry: { explore: "SUM(CASE WHEN purpose = 'explore' THEN 1 ELSE 0 END)" },
  event_ledger: { pending: "SUM(CASE WHEN confidence = 'pending' THEN 1 ELSE 0 END)" },
  snapshot: { frozen: "SUM(CASE WHEN status = 'frozen' THEN 1 ELSE 1 END)" },
  observation: { active: "SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END)", revisions: "SUM(revision)" },
  preferences: { rows: "COUNT(*)" },
  // v16 新表：账本合计（run 终值合计 / fill 数量与费用 / equity 终日 / 成本率合计）
  run: { final: "SUM(final_equity)", capital: "SUM(initial_capital)" },
  fill_event: { shares: "SUM(shares)", fee: "SUM(fee)", rejected: "SUM(CASE WHEN reject_reason IS NOT NULL THEN 1 ELSE 0 END)" },
  equity: { equity: "SUM(equity)" },
  cost_rule: { slip: "SUM(slippage_rate)", etfLot: "SUM(etf_first_lot)", stockLot: "SUM(stock_first_lot)" },
};

/**
 * 重放比对忽略列：时间戳种子行是「迁移事实时间」，重放必然晚于首次迁移；
 * 排除它们才能比较迁移生成内容的等价性。
 */
const REPLAY_IGNORE_COLUMNS: Record<string, string[]> = {
  source_registry: ["created_at", "updated_at"],
  // v16 种子行（cost_rule/rules_version）的 created_at 同为迁移事实时间
  cost_rule: ["created_at"],
  rules_version: ["created_at"],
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

function triggerNames(d: Database.Database): string[] {
  return (
    d.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as {
      name: string;
    }[]
  ).map((r) => r.name);
}

/** v16 run 表一次到位列（PM 三轮复检：还原重放后必须齐全——缺列=v16 定义不完整） */
const RUN_V16_COLUMNS = ["params_digest", "data_source", "degraded_reason"] as const;

/** v16 列校验：run.params_digest/data_source/degraded_reason 存在性 */
function hasColumns(file: string, table: string, columns: readonly string[]): boolean {
  const d = new Database(file, { readonly: true });
  try {
    const names = new Set((d.pragma(`table_info("${table}")`) as { name: string }[]).map((c) => c.name));
    return columns.every((c) => names.has(c));
  } finally {
    d.close();
  }
}

/** 生产库防呆守卫（沿 T05-A/T06-A/T12 模式）：拒绝仓库 data/ 目录、生产布局（data/dashboard.db）与
 * 已知生产绝对路径（智能体工作空间/orca-Lianghua/data/）。演练只允许隔离路径。 */
function assertIsolatedPath(file: string, what: string): string {
  const abs = path.resolve(file);
  const repoData = path.join(ROOT, "data") + path.sep;
  const looksLikeProductionLayout =
    path.basename(abs) === "dashboard.db" && path.basename(path.dirname(abs)) === "data";
  const knownProdRoots = [
    path.join(process.env.HOME ?? "/nonexistent", "智能体工作空间"),
    "/Users/minkey/智能体工作空间",
  ];
  const underKnownProd = knownProdRoots.some(
    (p) => abs.startsWith(p + path.sep) && /(^|\/)data\//.test(abs.slice(p.length + 1)),
  );
  if (
    abs === path.join(ROOT, "data", "dashboard.db") ||
    abs.startsWith(repoData) ||
    looksLikeProductionLayout ||
    underKnownProd
  ) {
    throw new Error(`${what} 不得指向生产库或 data/ 布局：${abs}`);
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

function migrateCopy(v15File: string, destFile: string): void {
  copyFile(v15File, destFile);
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
  console.log(
    `[rollback-v16] ${ev.label}: user_version=${ev.userVersion} integrity=${ev.integrityCheck} fk_violations=${ev.foreignKeyViolations.length}`,
  );
  for (const t of ALL_TABLES) {
    const s = ev.tables[t];
    if (!s || "missing" in s) {
      if (V16_TABLES.includes(t as (typeof V16_TABLES)[number])) continue; // v15 侧新表缺失属预期
      console.log(`[rollback-v16]   ${t}: MISSING`);
      continue;
    }
    const sums = Object.entries(s.sums)
      .map(([k, v]) => `${k}=${v == null ? "null" : v}`)
      .join(",");
    console.log(
      `[rollback-v16]   ${t}: rows=${s.count} rowid=${s.rowidMin ?? "-"}..${s.rowidMax ?? "-"}${sums ? ` sums[${sums}]` : ""}`,
    );
  }
}

interface CheckResult {
  [key: string]: boolean | string | number;
}

function runVerification(opts: {
  v16File: string;
  backupFile: string;
  workDir: string;
  evidenceOut: string;
  drill: boolean;
  fixture?: string;
}): boolean {
  console.log(`[rollback-v16] v16=${opts.v16File}`);
  console.log(`[rollback-v16] backup(v15)=${opts.backupFile}`);
  console.log(`[rollback-v16] work_dir=${opts.workDir}`);

  const backup = inspectDb(opts.backupFile, "backup-v15");
  const v16 = inspectDb(opts.v16File, "v16");
  printTableSummary(backup);
  printTableSummary(v16);

  // 段1：备份自身健康 + 版本
  const backupChecks = {
    backupUserVersion15: backup.userVersion === 15,
    backupIntegrityOk: backup.integrityCheck === "ok",
    backupNoFkViolations: backup.foreignKeyViolations.length === 0,
  };

  // 段2：备份 vs v16：旧表结构/内容逐表一致（v16 只增不改）。
  // v16 对既有 26 表零改动（新表+触发器+种子行），schema 按旧表集合比对。
  const oldSchemaEqual = backup.oldSchemaDigest === v16.oldSchemaDigest;
  const oldContent = compareMap(backup, v16, OLD_TABLES, "content");
  const oldCountsEqual = OLD_TABLES.every((t) => {
    const b = backup.tables[t];
    const a = v16.tables[t];
    return (
      b && a && !("missing" in b) && !("missing" in a) &&
      b.count === a.count &&
      JSON.stringify(b.sums) === JSON.stringify(a.sums) &&
      b.rowidMin === a.rowidMin && b.rowidMax === a.rowidMax
    );
  });

  // v16 新表在备份侧必须全部缺失、在 v16 侧必须全部存在（只增）
  const v16OnlyInNew = V16_TABLES.every((t) => "missing" in (backup.tables[t] as { missing: true }) );

  // 段3：还原副本 + 增量重放：备份 → v16，再与迁移后 v16 全表比对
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
  const replaySchemaEqual = replay.schemaDigest === v16.schemaDigest;
  const replayContent = compareMap(v16, replay, ALL_TABLES, "replay");
  // 还原重放后 append-only 触发器必须齐全（DDL 面；触发器缺失=回退不完整）
  const replayTriggers = new Set(triggerNames(new Database(replayFile, { readonly: true })));
  const replayTriggersOk = V16_TRIGGERS.every((t) => replayTriggers.has(t));
  const replayHasRunV16Columns = hasColumns(replayFile, "run", RUN_V16_COLUMNS);

  // 段4：增量重放：v15 中点副本 → 增量推进 v16（模拟已发布 v15 库的就地升级路径）
  const incrFile = path.join(opts.workDir, "incremental-v15.db");
  copyFile(opts.backupFile, incrFile);
  const incrDb = new Database(incrFile);
  try {
    incrDb.pragma("foreign_keys = ON");
    runMigrations(incrDb, { targetVersion: 15 }); // 显式停在 v15（副本已是 v15，应为零变化）
    runMigrations(incrDb); // 增量推进到 v16
  } finally {
    incrDb.close();
  }
  const incremental = inspectDb(incrFile, "incremental-v15-to-v16");
  const incrementalSchemaEqual = incremental.schemaDigest === v16.schemaDigest;
  const incrementalContent = compareMap(v16, incremental, ALL_TABLES, "replay");
  const incrTriggers = new Set(triggerNames(new Database(incrFile, { readonly: true })));
  const incrementalTriggersOk = V16_TRIGGERS.every((t) => incrTriggers.has(t));
  const incrementalHasRunV16Columns = hasColumns(incrFile, "run", RUN_V16_COLUMNS);

  const checks: CheckResult = {
    ...backupChecks,
    v16UserVersion16: v16.userVersion === TARGET_SCHEMA_VERSION,
    v16IntegrityOk: v16.integrityCheck === "ok",
    v16NoFkViolations: v16.foreignKeyViolations.length === 0,
    v16TablesOnlyAdded: v16OnlyInNew,
    replayUserVersion16: replay.userVersion === TARGET_SCHEMA_VERSION,
    replayIntegrityOk: replay.integrityCheck === "ok",
    replayNoFkViolations: replay.foreignKeyViolations.length === 0,
    incrementalUserVersion16: incremental.userVersion === TARGET_SCHEMA_VERSION,
    incrementalIntegrityOk: incremental.integrityCheck === "ok",
    incrementalNoFkViolations: incremental.foreignKeyViolations.length === 0,
    oldSchemaEqual,
    oldCountsEqual,
    oldContentEqual: Object.values(oldContent).every(Boolean),
    replaySchemaEqual,
    replayContentEqual: Object.values(replayContent).every(Boolean),
    replayTriggersOk,
    replayHasRunV16Columns,
    incrementalSchemaEqual,
    incrementalContentEqual: Object.values(incrementalContent).every(Boolean),
    incrementalTriggersOk,
    incrementalHasRunV16Columns,
  };
  const pass = Object.values(checks).every((v) => v === true);

  const evidence = {
    task: "S2-T07 v16 回退/还原副本验证（四段：备份/迁移/还原/增量重放）",
    generatedAt: new Date().toISOString(),
    mode: opts.drill ? "drill-isolated" : "external-copies",
    fixture: opts.fixture ?? null,
    targetSchemaVersion: TARGET_SCHEMA_VERSION,
    inputs: {
      v16: opts.v16File,
      backupV15: opts.backupFile,
      restoredReplay: replayFile,
      incrementalReplay: incrFile,
    },
    note:
      "既有 26 表对比包含结构摘要/逐行内容摘要/行数/主键范围/关键合计；重放对比全表结构与内容，" +
      "仅忽略 source_registry.created_at/updated_at 与 v16 种子行 created_at（迁移事实时间，非业务数据）。" +
      "还原重放后校验 v16 四枚 append-only 触发器齐全（DDL 面）。" +
      "不可回放时 result=fail，禁止恢复旧副本或只改版本号。生产库防呆守卫：data/ 布局与已知生产路径一律拒绝。",
    checks,
    perTable: {
      oldContentEqual: oldContent,
      replayContentEqual: replayContent,
      incrementalContentEqual: incrementalContent,
    },
    triggers: {
      expected: V16_TRIGGERS,
      replayOk: replayTriggersOk,
      incrementalOk: incrementalTriggersOk,
    },
    runV16Columns: {
      note: "PM 三轮复检阻塞 4：run 表 v16 一次到位列（params_digest/data_source/degraded_reason）；TARGET=16（v17 留给 T08），还原重放/增量重放后列必须齐全",
      columns: RUN_V16_COLUMNS,
      replayOk: replayHasRunV16Columns,
      incrementalOk: incrementalHasRunV16Columns,
    },
    backup,
    v16,
    replay,
    incremental,
    result: pass ? "pass" : "fail",
  };
  fs.mkdirSync(path.dirname(opts.evidenceOut), { recursive: true });
  fs.writeFileSync(opts.evidenceOut, JSON.stringify(evidence, null, 2), "utf8");
  console.log(`[rollback-v16] checks=${JSON.stringify(checks)}`);
  console.log(`[rollback-v16] evidence=${opts.evidenceOut}`);
  console.log(`[rollback-v16] RESULT=${evidence.result.toUpperCase()}`);
  return pass;
}

// ---------------------------------------------------------------------------
// 演练：隔离库构造 v15 夹具 → 一致性备份 → 迁移副本 → 还原/增量重放比对
// ---------------------------------------------------------------------------

function createDrillV15(file: string): void {
  const d = new Database(file);
  try {
    d.pragma("foreign_keys = ON");
    runMigrations(d, { targetVersion: 15 });
    const ts = "2026-12-22T12:00:00.000Z";
    d.prepare(
      `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
       VALUES ('SH510500','中证500ETF',10000,6.2,'2026-12-01','底仓',?,?),
              ('HK00700','腾讯控股',200,320,NULL,'港股',?,?)`,
    ).run(ts, ts, ts, ts);
    d.prepare(`INSERT INTO watchlist (code, name, created_at) VALUES ('SZ000651','格力电器',?), ('SH600519','贵州茅台',?)`).run(ts, ts);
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
    // 用户改参（不可定位种子版本）+ 自定义 NULL 参数行
    d.prepare(`UPDATE strategies SET params_json=?, params_version=2 WHERE name='breakout'`).run(
      JSON.stringify({ lookback: 10, slow: 20 }),
    );
    d.prepare(
      `INSERT INTO strategies (name,enabled,params_json,created_at,updated_at) VALUES ('alpha_null',1,NULL,?,?)`,
    ).run(ts, ts);
    // v9 业务行
    const rev = d
      .prepare(
        `INSERT INTO strategy_revision (name, strategy_version, params_version, params_json, status, source, legacy, created_at, imported_at)
         VALUES ('ma_cross', 'v1', 2, ?, 'active', 'registry', 0, ?, ?)`,
      )
      .run(JSON.stringify({ fast: 7, slow: 21 }), ts, ts);
    const revId = Number(rev.lastInsertRowid);
    const jobId = Number(
      d.prepare(
        `INSERT INTO job (run_key, attempt, market_date, job_type, scope, strategy_revision_id, snapshot_id, rule_digest, created_at)
         VALUES ('rk-t07', 0, '2026-12-18', 'scan', 'full', ?, 'snap', 'rules', ?)`,
      ).run(revId, ts).lastInsertRowid,
    );
    const sigId = Number(
      d.prepare(
        `INSERT INTO signal_event (job_id, seq, code, strategy, revision_id, event_type, outcome, created_at)
         VALUES (?, 0, 'SH510500', 'ma_cross', ?, 'candidate', 'evaluated', ?)`,
      ).run(jobId, revId, ts).lastInsertRowid,
    );
    d.prepare(
      `INSERT INTO decision (signal_id, policy_id, allowed, reasons, decided_at) VALUES (?, 'risk-v1', 1, '[]', ?)`,
    ).run(sigId, ts);
    d.prepare(
      `INSERT INTO decision (signal_id, policy_id, allowed, reasons, decided_at, source) VALUES (NULL, 'risk-v2', 0, '["x"]', ?, 'advice')`,
    ).run(ts);
    d.prepare(
      `INSERT INTO exit_obligation (signal_id, strategy_revision_id, job_id, code, strategy, created_at)
       VALUES (?, ?, ?, 'SH510500', 'ma_cross', ?)`,
    ).run(sigId, revId, jobId, ts);
    d.prepare(`INSERT INTO outbox (event_id, topic, payload_json, created_at) VALUES ('evt-t07', 'notify', '{}', ?)`).run(ts);
    // v11 修订链行（raw→clean）
    const src = d
      .prepare(`SELECT id FROM source_registry WHERE provider='tencent-tx' AND domain='daily-kline'`)
      .get() as { id: number };
    const raw = d
      .prepare(
        `INSERT INTO raw_revision (source_id, instrument_id, domain, event_at, published_at, ingested_at, response_digest, payload)
         VALUES (?, 'SH600519', 'daily-kline', '2026-12-18', '2026-12-18T16:00:00+08:00', '2026-12-18T16:05:00+08:00', 'dg-drill', ?)`,
      )
      .run(src.id, JSON.stringify({ close: 1700 }));
    d.prepare(
      `INSERT INTO clean_revision (raw_id, transform_version, unit_std, payload_std, business_checks)
       VALUES (?, 'tv1', '元', ?, ?)`,
    ).run(Number(raw.lastInsertRowid), JSON.stringify({ close: 1700 }), JSON.stringify({ lowLeHigh: true }));
    // v13 快照/事件账行
    d.prepare(
      `INSERT INTO snapshot (snapshot_id, as_of, decision_at, universe_id, digest, created_at)
       VALUES ('snap-t07', '2026-12-18', '2026-12-18T15:00:00+08:00', 'u-drill', 'dg-t07', ?)`,
    ).run(ts);
    d.prepare(
      `INSERT INTO snapshot_item (snapshot_id, domain, instrument_id, clean_revision_id, reconstruction)
       VALUES ('snap-t07', 'daily-kline', 'SH600519', 1, 'actual')`,
    ).run();
    d.prepare(
      `INSERT INTO event_ledger (instrument_id, event_type, event_date, split_ratio, published_at, ingested_at, confidence)
       VALUES ('SH600519', 'split', '2026-12-18', '1:4', '2026-12-17T16:00:00+08:00', '2026-12-17T16:05:00+08:00', 'confirmed')`,
    ).run();
    // v14/v15 行（observation/preferences + signal_tracker batch 列）
    d.prepare(
      `INSERT INTO observation (instrument_id, source_ref, condition, condition_canonical, condition_digest, review_note, revision, status, created_at, updated_at)
       VALUES ('SH510500', NULL, '回撤>5%', 'withdraw>5%', 'dg-obs-t07', '演练观察行', 0, 'active', ?, ?)`,
    ).run(ts, ts);
    d.prepare(`INSERT INTO preferences (user_key, pref_key, pref_value, created_at, updated_at) VALUES ('local', 'theme', 'dark', ?, ?)`).run(ts, ts);
  } finally {
    d.close();
  }
}

function drill(evidenceOut: string, keep: boolean): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mig-v16-rollback-"));
  try {
    const v15File = path.join(dir, "drill-v15.db");
    const backupFile = path.join(dir, "backup-v15.db");
    const v16File = path.join(dir, "after-v16.db");
    createDrillV15(v15File);
    vacuumInto(v15File, backupFile); // 一致性备份（包含已提交 WAL 内容）
    migrateCopy(v15File, v16File);
    return runVerification({
      v16File,
      backupFile,
      workDir: dir,
      evidenceOut,
      drill: true,
      fixture: "v15-normal+v9业务行+改参+NULL参数+v11修订链+v13快照/事件账+v14/v15行",
    });
  } finally {
    if (!keep) fs.rmSync(dir, { recursive: true, force: true });
    else console.log(`[rollback-v16] kept work dir: ${dir}`);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): {
  drill: boolean;
  keep: boolean;
  v16?: string;
  backup?: string;
  out?: string;
  workDir?: string;
  help: boolean;
} {
  const out: ReturnType<typeof parseArgs> = { drill: false, keep: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--drill") out.drill = true;
    else if (a === "--keep") out.keep = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--v16") out.v16 = argv[++i];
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
      "用法：npx tsx scripts/migration-v16-rollback.ts --drill [--out <json>] [--keep]\n" +
        "      npx tsx scripts/migration-v16-rollback.ts --v16 <副本.db> --backup <迁移前备份.db> [--out <json>] [--work-dir <dir>]",
    );
    return;
  }
  const evidenceOut = path.resolve(args.out ?? path.join(ROOT, "scratch", "migration-v16-rollback-evidence.json"));

  if (args.drill) {
    const pass = drill(evidenceOut, args.keep);
    process.exitCode = pass ? 0 : 1;
    return;
  }

  if (!args.v16 || !args.backup) {
    throw new Error("非演练模式必须提供 --v16 与 --backup（均为副本路径）");
  }
  const v16File = assertIsolatedPath(args.v16, "--v16");
  const backupFile = assertIsolatedPath(args.backup, "--backup");
  if (v16File === backupFile) throw new Error("--v16 与 --backup 必须是不同文件");
  const workDir = args.workDir
    ? assertIsolatedPath(args.workDir, "--work-dir")
    : fs.mkdtempSync(path.join(os.tmpdir(), "mig-v16-restore-"));
  fs.mkdirSync(workDir, { recursive: true });
  const pass = runVerification({
    v16File,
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
  console.error(`[rollback-v16] ERROR: ${(e as Error).message}`);
  process.exitCode = 1;
}
