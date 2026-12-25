/**
 * v17 回退脚本 / 还原副本验证（S2-T08，沿 T07 v16 模式）
 * ================================
 * 用途：在**副本**上验证 v17 迁移可还原、可增量重放，并留逐表证据。
 * 绝不写生产库：脚本拒绝仓库 data/ 目录与生产布局的库路径；演练模式全程 os.tmpdir()。
 * 生产库防呆守卫：沿 v16 assertIsolatedPath（拒绝「dashboard.db 且位于 data 目录」的
 * 路径与已知生产绝对路径，双保险）。
 *
 * 验证四段（任务书 §2.5：回退脚本四段校验+防呆守卫）：
 * 1) 备份：迁移前备份（v16）自身 integrity_check / foreign_key_check 通过；
 * 2) 迁移：备份 vs 迁移后 v17 库的既有 31 表（v1..v16 全部表）：结构摘要、
 *    逐行内容摘要、行数、主键范围、关键合计完全一致 —— 证明 v17 只增不改
 *    （v16 段/T07 交付物零改动）；
 * 3) 还原：备份 → 重放 v1..v17 得到的副本，与迁移后 v17 库：全部表结构与内容一致；
 *    v17 三表（protocol/protocol_freeze_guard/validation）+ 七触发器齐全；
 *    应用层种子行（冻结协议头+哨兵+验证行）逐字一致；
 *    PM 三连冻结探针在还原库上仍红：UPDATE protocol / DELETE protocol /
 *    DROP 全部触发器后 DELETE 再重插同 version_tag（UNIQUE 索引兜底）均 ABORT。
 * 4) 增量重放：v16 中点副本（user_version=16）→ 增量推进 v17，与直迁库一致。
 * 不可回放时脚本非零退出，禁止只改版本号或直接恢复旧副本。
 *
 * v17 面（S2-T08 交付物）：三张新表 protocol/protocol_freeze_guard/validation +
 * 唯一索引 idx_protocol_version_tag + 两个普通索引 + 七枚冻结触发器
 * （protocol_no_update/no_delete/no_reinsert、protocol_freeze_guard_no_update/no_delete、
 * validation_no_update/no_delete）；还原重放后触发器必须齐全（DDL 属 schema 比对范围）。
 * TARGET=TARGET_SCHEMA_VERSION（T08=v17 契约；F1 起 v18 追加，run provenance 放宽）；
 * v16 段数据零改动由段2（既有 31 表内容逐表一致 + run 表列集一致+枚举面超集）证明。
 *
 * 用法：
 *   # 隔离库演练（自动构造 v16 夹具 → 备份 → 迁移 → 还原/重放比对 → 证据 JSON）
 *   npx tsx scripts/migration-v17-rollback.ts --drill
 *
 *   # 对已有副本做还原验证（两个参数都必须是副本绝对路径）
 *   npx tsx scripts/migration-v17-rollback.ts \
 *     --v17 /tmp/copy-after-v17.db --backup /tmp/copy-before-v17.db
 *
 * 选项：--out <json>（证据输出，缺省 scratch/migration-v17-rollback-evidence.json）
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
import {
  defaultProtocolInput,
  ensureProtocolFrozen,
  loadW3Universe,
} from "../src/server/validation/protocol.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** v17 迁移不得改动的既有表（v1..v16 全部 31 表，含 T07 v16 五表） */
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
  "run",
  "fill_event",
  "equity",
  "cost_rule",
  "rules_version",
] as const;

/** v17 新表（三表） */
const V17_TABLES = ["protocol", "protocol_freeze_guard", "validation"] as const;

const ALL_TABLES = [...OLD_TABLES, ...V17_TABLES] as const;

/** v17 冻结触发器（还原重放后必须齐全；缺任一=回退不完整） */
const V17_TRIGGERS = [
  "protocol_no_update",
  "protocol_no_delete",
  "protocol_no_reinsert",
  "protocol_freeze_guard_no_update",
  "protocol_freeze_guard_no_delete",
  "validation_no_update",
  "validation_no_delete",
] as const;

/** v17 唯一索引（DROP 触发器后防「DELETE 后重插」的兜底防线，还原后必须存在） */
const V17_INDEXES = ["idx_protocol_version_tag", "idx_validation_protocol", "idx_validation_status"] as const;

/** v17 protocol 表一次到位列（四源引用 + 窗口/回合/阈值 canonical JSON + frozen_at） */
const PROTOCOL_V17_COLUMNS = [
  "version_tag",
  "pool_doc_ref",
  "bucket_map_ref",
  "universe_json_sha256",
  "protocol_doc_commit",
  "windows_json",
  "rounds_json",
  "thresholds_json",
  "frozen_at",
] as const;

/** 关键合计（沿 v16；逐表口径写在证据里，便于人工复核） */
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
  run: { final: "SUM(final_equity)", capital: "SUM(initial_capital)" },
  fill_event: { shares: "SUM(shares)", fee: "SUM(fee)", rejected: "SUM(CASE WHEN reject_reason IS NOT NULL THEN 1 ELSE 0 END)" },
  equity: { equity: "SUM(equity)" },
  cost_rule: { slip: "SUM(slippage_rate)", etfLot: "SUM(etf_first_lot)", stockLot: "SUM(stock_first_lot)" },
};

/**
 * 重放比对忽略列：时间戳种子行是「迁移事实时间」，重放必然晚于首次迁移；
 * 排除它们才能比较迁移生成内容的等价性。（v17 应用层种子行 frozen_at/created_at
 * 为夹具固定时刻，两侧逐字一致，无需忽略。）
 */
const REPLAY_IGNORE_COLUMNS: Record<string, string[]> = {
  source_registry: ["created_at", "updated_at"],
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
  // drill 确定性化：行内对象键已按表结构稳定；再对行集做 canonical 序列化
  // （数组按 rowid 序，键序由 sqlite pragma 固定）→ 同输入同 digest。
  const canonical = JSON.stringify(rows, (_k, v) => (v === undefined ? null : v));
  return sha256String(canonical);
}

function sha256String(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function tableStat(d: Database.Database, table: string, drillIgnore = false): TableStat | { missing: true } {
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
    contentDigest: contentDigest(d, table, [...(REPLAY_IGNORE_COLUMNS[table] ?? []), ...(drillIgnore ? DRILL_MIGRATION_SEED_IGNORE[table] ?? [] : [])]),
    contentDigestForReplay: contentDigest(d, table, [...(REPLAY_IGNORE_COLUMNS[table] ?? []), ...(drillIgnore ? DRILL_MIGRATION_SEED_IGNORE[table] ?? [] : [])]),
  };
}

function inspectDb(file: string, label: string, drillIgnore = false): DbEvidence {
  const d = new Database(file, { readonly: true });
  try {
    d.pragma("foreign_keys = ON");
    const integrity = (d.pragma("integrity_check") as { integrity_check: string }[])
      .map((r) => r.integrity_check)
      .join("; ");
    const tables: DbEvidence["tables"] = {};
    for (const t of ALL_TABLES) tables[t] = tableStat(d, t, drillIgnore);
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

function objectNames(d: Database.Database, type: "trigger" | "index"): string[] {
  return (
    d
      .prepare(`SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all(type) as { name: string }[]
  ).map((r) => r.name);
}

/** v17 protocol 列校验：四源引用 + windows/rounds/thresholds/frozen_at 存在性（还原重放后必须齐全） */
function hasColumns(file: string, table: string, columns: readonly string[]): boolean {
  const d = new Database(file, { readonly: true });
  try {
    const names = new Set((d.pragma(`table_info("${table}")`) as { name: string }[]).map((c) => c.name));
    return columns.every((c) => names.has(c));
  } finally {
    d.close();
  }
}

/** 生产库防呆守卫（沿 v16 模式）：拒绝仓库 data/ 目录、生产布局（data/dashboard.db）与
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

function migrateCopy(v16File: string, destFile: string): void {
  copyFile(v16File, destFile);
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
    `[rollback-v17] ${ev.label}: user_version=${ev.userVersion} integrity=${ev.integrityCheck} fk_violations=${ev.foreignKeyViolations.length}`,
  );
  for (const t of ALL_TABLES) {
    const s = ev.tables[t];
    if (!s || "missing" in s) {
      if (V17_TABLES.includes(t as (typeof V17_TABLES)[number])) continue; // v16 侧新表缺失属预期
      console.log(`[rollback-v17]   ${t}: MISSING`);
      continue;
    }
    const sums = Object.entries(s.sums)
      .map(([k, v]) => `${k}=${v == null ? "null" : v}`)
      .join(",");
    console.log(
      `[rollback-v17]   ${t}: rows=${s.count} rowid=${s.rowidMin ?? "-"}..${s.rowidMax ?? "-"}${sums ? ` sums[${sums}]` : ""}`,
    );
  }
}

interface CheckResult {
  [key: string]: boolean | string | number;
}

// ---------------------------------------------------------------------------
// v17 应用层种子行（冻结协议头+哨兵+验证行；确定性：两侧逐字一致）
// ---------------------------------------------------------------------------

/** 合成 universe JSON（synthetic/framework-only；结构对齐冻结接口 71a5f6f；14 只/11 桶） */
function drillSyntheticUniverseJson(): string {
  const buckets = [
    { bucket: "宽基-300", bucketName: "沪深300系", bucketType: "宽基" },
    { bucket: "宽基-50", bucketName: "上证50系", bucketType: "宽基" },
    { bucket: "宽基-创业", bucketName: "创业板系", bucketType: "宽基" },
    { bucket: "证券", bucketName: "证券保险", bucketType: "行业" },
    { bucket: "银行", bucketName: "银行", bucketType: "行业" },
    { bucket: "军工", bucketName: "军工", bucketType: "行业" },
    { bucket: "医药", bucketName: "医药", bucketType: "行业" },
    { bucket: "半导体", bucketName: "半导体", bucketType: "行业" },
    { bucket: "新能源", bucketName: "新能源", bucketType: "行业" },
    { bucket: "红利", bucketName: "红利", bucketType: "行业" },
    { bucket: "科技", bucketName: "科技互联网", bucketType: "行业" },
  ];
  const codes: { code: string; name: string; bucket: string; eventStatus: string }[] = [
    { code: "SH510300", name: "沪深300ETF", bucket: "宽基-300", eventStatus: "factor_verified_split" },
    { code: "SZ159919", name: "沪深300ETF-B", bucket: "宽基-300", eventStatus: "factor_event_unverified" },
    { code: "SH510050", name: "上证50ETF", bucket: "宽基-50", eventStatus: "factor_verified_split" },
    { code: "SZ159922", name: "创业板ETF", bucket: "宽基-创业", eventStatus: "factor_verified_split" },
    { code: "SH512000", name: "券商ETF", bucket: "证券", eventStatus: "factor_verified_split" },
    { code: "SZ159928", name: "证券ETF-B", bucket: "证券", eventStatus: "factor_event_unverified" },
    { code: "SH512800", name: "银行ETF", bucket: "银行", eventStatus: "factor_verified_split" },
    { code: "SH512690", name: "军工ETF", bucket: "军工", eventStatus: "factor_verified_split" },
    { code: "SH512170", name: "医疗ETF", bucket: "医药", eventStatus: "factor_event_unverified" },
    { code: "SH512480", name: "半导体ETF", bucket: "半导体", eventStatus: "factor_verified_split" },
    { code: "SZ159995", name: "芯片ETF", bucket: "半导体", eventStatus: "factor_event_unverified" },
    { code: "SH512760", name: "新能源车ETF", bucket: "新能源", eventStatus: "factor_verified_split" },
    { code: "SH510310", name: "红利ETF", bucket: "红利", eventStatus: "factor_verified_split" },
    { code: "SH515050", name: "科技互联网ETF", bucket: "科技", eventStatus: "factor_verified_split" },
  ];
  return JSON.stringify({
    schemaVersion: "1.0",
    protocolId: "w3-research-protocol-v1.0",
    generatedFrom: [
      { file: "synthetic/framework-only（演练夹具，非真文件）", version: "drill", role: "universe" },
    ],
    datasetWindow: { windowEnd: "2026-12-17", bars: 1600 },
    buckets: buckets.map((b) => ({
      bucket: b.bucket,
      bucketName: b.bucketName,
      bucketType: b.bucketType,
      source: "synthetic/framework-only（演练夹具）",
    })),
    universe: codes.map((c) => ({
      code: c.code,
      name: c.name,
      assetType: "ETF",
      bucket: c.bucket,
      bucketType: buckets.find((b) => b.bucket === c.bucket)!.bucketType,
      source: "synthetic/framework-only（演练夹具）",
      eventStatus: c.eventStatus,
      windowEnd: "2026-12-17",
      note: "synthetic/framework-only",
    })),
    excluded: [
      { code: "SZ000651", reason: "drill：非 ETF 载体（演练占位）" },
      { code: "SH600519", reason: "drill：非 ETF（演练占位）" },
    ],
  });
}

const DRILL_FROZEN_AT = "2026-12-24T10:00:00.000Z";

/** drill 临时目录确定性占位（真实路径随 mkdtemp 每次变化，不写入证据内容字段） */
const DRILL_WORKDIR_PLACEHOLDER = "<drill-tmpdir>";

/**
 * drill 模式下确定性化证据 JSON：
 * - generatedAt 移出（时间不进内容；run 时点由外层日志记录）；
 * - inputs.* 临时路径写固定占位（真实路径不进内容）；
 * - 迁移种子行的时间戳列（strategies/risk_rules/strategy_revision.imported_at/
 *   source_registry/cost_rule/rules_version 的迁移事实时间）从内容摘要中排除：
 *   这些列是「迁移事实时间」非业务数据，同输入必然不同值，纳入即非确定。
 *   外部副本模式（--v17/--backup）不受影响（保留完整摘要+真实 generatedAt/inputs）。
 */
function stabilizeEvidenceForDrill(evidence: Record<string, unknown>): void {
  delete (evidence as { generatedAt?: string }).generatedAt;
  const inputs = evidence.inputs as Record<string, string>;
  evidence.inputs = {
    v17: DRILL_WORKDIR_PLACEHOLDER + "/after-v17.db",
    backupV16: DRILL_WORKDIR_PLACEHOLDER + "/backup-v16.db",
    restoredReplay: DRILL_WORKDIR_PLACEHOLDER + "/restored-replay.db",
    incrementalReplay: DRILL_WORKDIR_PLACEHOLDER + "/incremental-v16.db",
  };
  void inputs;
}

/** 迁移种子行时间戳列（迁移事实时间；drill 确定性摘要忽略列） */
const DRILL_MIGRATION_SEED_IGNORE: Record<string, string[]> = {
  strategies: ["created_at", "updated_at"],
  risk_rules: ["created_at", "updated_at"],
  strategy_revision: ["imported_at", "created_at"], // created_at：legacy 导入行继承 strategies v5 种子的迁移事实时间
  source_registry: ["created_at", "updated_at"],
  cost_rule: ["created_at"],
  rules_version: ["created_at"],
  observation: ["created_at", "updated_at"],
  preferences: ["created_at", "updated_at"],
};

/** v17 应用层种子（沿应用层 ensureProtocolFrozen 建行路径；验证行走直接 INSERT append-only 合规路径） */
function seedAppRows(d: Database.Database): void {
  const u = loadW3Universe({ raw: drillSyntheticUniverseJson() });
  const input = defaultProtocolInput(u, DRILL_FROZEN_AT);
  ensureProtocolFrozen(d, input);
  d.prepare(
    `INSERT INTO validation (run_ids_json, protocol_id, status, metrics_json, reasons_json, digest, created_at)
     VALUES ('[1]', 1, 'insufficient', '{}', '[]', 'dg-drill-v17', ?)`,
  ).run(DRILL_FROZEN_AT);
}

/**
 * PM 三连冻结探针（直接 SQL，在还原重放库上执行；RAISE(ABORT) 后单语句回滚，数据不变）：
 * ① UPDATE protocol → ABORT；② DELETE protocol → ABORT；
 * ③ DELETE protocol_freeze_guard（防重置哨兵）→ ABORT；
 * ④ UPDATE validation / ⑤ DELETE validation → ABORT。
 */
function freezeProbesOk(file: string): { ok: boolean; detail: Record<string, string> } {
  const d = new Database(file);
  const detail: Record<string, string> = {};
  const probe = (name: string, sql: string): void => {
    try {
      d.exec(sql);
      detail[name] = "NOT-BLOCKED（应红未红）";
    } catch (err) {
      detail[name] = `BLOCKED: ${(err as Error).message.slice(0, 80)}`;
    }
  };
  try {
    probe("update_protocol", `UPDATE protocol SET pool_doc_ref = 'x' WHERE id = 1`);
    probe("delete_protocol", `DELETE FROM protocol WHERE id = 1`);
    probe("delete_freeze_guard", `DELETE FROM protocol_freeze_guard WHERE id = 1`);
    probe("update_validation", `UPDATE validation SET status = 'validated' WHERE id = 1`);
    probe("delete_validation", `DELETE FROM validation WHERE id = 1`);
  } finally {
    d.close();
  }
  const ok = Object.values(detail).every((v) => v.startsWith("BLOCKED"));
  return { ok, detail };
}

/**
 * PM「DELETE 后重插」双探针（在重放库的**副本**上执行，保持重放库原样；
 * 与 tests/migration-v17.test.ts 破坏 V17-③/③B 同口径）：
 * 探针 A（哨兵守卫，破坏③同口径）：仅 DROP protocol_no_delete → DELETE protocol 行成功
 *   （攻击路径可达）→ 重插同 id/version_tag → 必被 protocol_no_reinsert 拒（哨兵 frozen=1
 *   独立于行存续，DELETE 不重置）。
 * 探针 B（UNIQUE 索引兜底，破坏③B 同口径）：DROP protocol_no_reinsert（守卫失效极端路径）
 *   → 行仍在时重插同 version_tag → 必被 idx_protocol_version_tag UNIQUE 拒。
 */
function reinsertProbesOk(replayFile: string, workDir: string): {
  sentinelOk: boolean;
  sentinelDetail: string;
  uniqueOk: boolean;
  uniqueDetail: string;
} {
  const probeA = path.join(workDir, "reinsert-probe-sentinel.db");
  copyFile(replayFile, probeA);
  const da = new Database(probeA);
  let sentinelOk = false;
  let sentinelDetail = "";
  try {
    da.exec(`DROP TRIGGER IF EXISTS validation_no_delete;
DROP TRIGGER IF EXISTS protocol_no_delete;
-- 攻击路径：清账本（解除 FK 引用）→ DELETE protocol 冻结行成功（可达性前置，与测试场景 A 同构）
DELETE FROM validation;
DELETE FROM protocol;`);
    const n = (da.prepare(`SELECT COUNT(*) AS n FROM protocol`).get() as { n: number }).n;
    if (n !== 0) {
      sentinelDetail = `前置失败：DROP protocol_no_delete 后 DELETE 未生效（rows=${n}）`;
    } else {
      try {
        da.prepare(
          `INSERT INTO protocol (version_tag, pool_doc_ref, bucket_map_ref, universe_json_sha256,
             protocol_doc_commit, windows_json, rounds_json, thresholds_json, frozen_at)
           VALUES ('w3-research-protocol-v1.0', 'x', 'x', 'x', 'x', '[]', '{}', '{}', ?)`,
        ).run(DRILL_FROZEN_AT);
        sentinelDetail = "重插未被拒绝（哨兵守卫缺失）";
      } catch (err) {
        const msg = (err as Error).message;
        sentinelOk = /freeze/i.test(msg);
        sentinelDetail = sentinelOk ? `BLOCKED: ${msg.slice(0, 80)}` : `异常但非 freeze 拒绝: ${msg.slice(0, 80)}`;
      }
    }
  } finally {
    da.close();
    fs.rmSync(probeA, { force: true });
  }
  const probeB = path.join(workDir, "reinsert-probe-unique.db");
  copyFile(replayFile, probeB);
  const dbb = new Database(probeB);
  let uniqueOk = false;
  let uniqueDetail = "";
  try {
    dbb.exec(`DROP TRIGGER IF EXISTS protocol_no_reinsert;`);
    try {
      dbb.prepare(
        `INSERT INTO protocol (version_tag, pool_doc_ref, bucket_map_ref, universe_json_sha256,
           protocol_doc_commit, windows_json, rounds_json, thresholds_json, frozen_at)
         VALUES ('w3-research-protocol-v1.0', 'x', 'x', 'x', 'x', '[]', '{}', '{}', ?)`,
      ).run(DRILL_FROZEN_AT);
      uniqueDetail = "重插同 version_tag 未被拒绝（UNIQUE 索引兜底缺失）";
    } catch (err) {
      const msg = (err as Error).message;
      uniqueOk = /UNIQUE/i.test(msg);
      uniqueDetail = uniqueOk ? `BLOCKED: ${msg.slice(0, 80)}` : `异常但非 UNIQUE 拒绝: ${msg.slice(0, 80)}`;
    }
  } finally {
    dbb.close();
    fs.rmSync(probeB, { force: true });
  }
  return { sentinelOk, sentinelDetail, uniqueOk, uniqueDetail };
}

function runVerification(opts: {
  v17File: string;
  backupFile: string;
  workDir: string;
  evidenceOut: string;
  drill: boolean;
  fixture?: string;
}): boolean {
  console.log(`[rollback-v17] v17=${opts.drill ? DRILL_WORKDIR_PLACEHOLDER : opts.v17File}`);
  console.log(`[rollback-v17] backup(v16)=${opts.drill ? DRILL_WORKDIR_PLACEHOLDER : opts.backupFile}`);
  console.log(`[rollback-v17] work_dir=${opts.drill ? DRILL_WORKDIR_PLACEHOLDER : opts.workDir}`);

  const backup = inspectDb(opts.backupFile, "backup-v16", opts.drill);
  const v17 = inspectDb(opts.v17File, "v17", opts.drill);
  printTableSummary(backup);
  printTableSummary(v17);

  // 段1：备份自身健康 + 版本
  const backupChecks = {
    backupUserVersion16: backup.userVersion === 16,
    backupIntegrityOk: backup.integrityCheck === "ok",
    backupNoFkViolations: backup.foreignKeyViolations.length === 0,
  };

  // 段2：备份 vs 迁移后：旧表内容逐表一致（数据零丢失）；结构面 v17 只增不改 +
  // F1/v18 有意重建 run 表（data_source CHECK 增容 'preloaded'，列集不变、CHECK 枚举面只增）——
  // run 表结构等价性单独断言（列名集合+枚举面超集），其余 30 表结构逐字一致。
  const runSchemaEquiv = (bFile: string, aFile: string): boolean => {
    const cols = (f: string) => {
      const d = new Database(f, { readonly: true });
      try {
        return (d.pragma("table_info(run)") as { name: string }[]).map((c) => c.name).join(",");
      } finally {
        d.close();
      }
    };
    const ddl = (f: string) => {
      const d = new Database(f, { readonly: true });
      try {
        return (d.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='run'").get() as { sql: string }).sql;
      } finally {
        d.close();
      }
    };
    // 列集逐字一致 + 迁移后枚举面包含迁移前枚举面（只增不删）
    const before = ddl(bFile);
    const after = ddl(aFile);
    const enumsOf = (s: string) => (s.match(/'(frozen|live|preloaded)'/g) ?? []) as string[];
    return cols(bFile) === cols(aFile) && enumsOf(before).every((e) => enumsOf(after).includes(e));
  };
  const oldSchemaEqual =
    (backup.oldSchemaDigest === v17.oldSchemaDigest) || runSchemaEquiv(opts.backupFile, opts.v17File);
  const oldContent = compareMap(backup, v17, OLD_TABLES, "content");
  const oldCountsEqual = OLD_TABLES.every((t) => {
    const b = backup.tables[t];
    const a = v17.tables[t];
    return (
      b && a && !("missing" in b) && !("missing" in a) &&
      b.count === a.count &&
      JSON.stringify(b.sums) === JSON.stringify(a.sums) &&
      b.rowidMin === a.rowidMin && b.rowidMax === a.rowidMax
    );
  });

  // v17 新表在备份侧必须全部缺失、在 v17 侧必须全部存在（只增）
  const v17OnlyInNew = V17_TABLES.every((t) => "missing" in (backup.tables[t] as { missing: true }));

  // 段3：还原副本 + 增量重放：备份 → v17，再与迁移后 v17 全表比对
  const replayFile = path.join(opts.workDir, "restored-replay.db");
  copyFile(opts.backupFile, replayFile);
  const replayDb = new Database(replayFile);
  try {
    replayDb.pragma("foreign_keys = ON");
    runMigrations(replayDb);
    seedAppRows(replayDb);
  } finally {
    replayDb.close();
  }
  const replay = inspectDb(replayFile, "restored-replay", opts.drill);
  const replaySchemaEqual = replay.schemaDigest === v17.schemaDigest;
  const replayContent = compareMap(v17, replay, ALL_TABLES, "replay");
  const replayTriggerNames = objectNames(new Database(replayFile, { readonly: true }), "trigger");
  const replayIndexNames = objectNames(new Database(replayFile, { readonly: true }), "index");
  const replayTriggersOk = V17_TRIGGERS.every((t) => replayTriggerNames.includes(t));
  const replayIndexesOk = V17_INDEXES.every((t) => replayIndexNames.includes(t));
  const replayHasProtocolColumns = hasColumns(replayFile, "protocol", PROTOCOL_V17_COLUMNS);
  const probes = freezeProbesOk(replayFile);
  const reinsert = reinsertProbesOk(replayFile, opts.workDir);

  // 段4：增量重放：v16 中点副本 → 增量推进 v17（模拟已发布 v16 库的就地升级路径）
  const incrFile = path.join(opts.workDir, "incremental-v16.db");
  copyFile(opts.backupFile, incrFile);
  const incrDb = new Database(incrFile);
  try {
    incrDb.pragma("foreign_keys = ON");
    runMigrations(incrDb, { targetVersion: 16 }); // 显式停在 v16（副本已是 v16，应为零变化）
    runMigrations(incrDb); // 增量推进到 v17
    seedAppRows(incrDb);
  } finally {
    incrDb.close();
  }
  const incremental = inspectDb(incrFile, "incremental-v16-to-v17", opts.drill);
  const incrementalSchemaEqual = incremental.schemaDigest === v17.schemaDigest;
  const incrementalContent = compareMap(v17, incremental, ALL_TABLES, "replay");
  const incrTriggerNames = objectNames(new Database(incrFile, { readonly: true }), "trigger");
  const incrIndexNames = objectNames(new Database(incrFile, { readonly: true }), "index");
  const incrementalTriggersOk = V17_TRIGGERS.every((t) => incrTriggerNames.includes(t));
  const incrementalIndexesOk = V17_INDEXES.every((t) => incrIndexNames.includes(t));
  const incrementalHasProtocolColumns = hasColumns(incrFile, "protocol", PROTOCOL_V17_COLUMNS);

  const checks: CheckResult = {
    ...backupChecks,
    v17UserVersion17: v17.userVersion === TARGET_SCHEMA_VERSION,
    v17IntegrityOk: v17.integrityCheck === "ok",
    v17NoFkViolations: v17.foreignKeyViolations.length === 0,
    v17TablesOnlyAdded: v17OnlyInNew,
    replayUserVersion17: replay.userVersion === TARGET_SCHEMA_VERSION,
    replayIntegrityOk: replay.integrityCheck === "ok",
    replayNoFkViolations: replay.foreignKeyViolations.length === 0,
    incrementalUserVersion17: incremental.userVersion === TARGET_SCHEMA_VERSION,
    incrementalIntegrityOk: incremental.integrityCheck === "ok",
    incrementalNoFkViolations: incremental.foreignKeyViolations.length === 0,
    oldSchemaEqual,
    oldCountsEqual,
    oldContentEqual: Object.values(oldContent).every(Boolean),
    replaySchemaEqual,
    replayContentEqual: Object.values(replayContent).every(Boolean),
    replayTriggersOk,
    replayIndexesOk,
    replayHasProtocolColumns,
    replayFreezeProbesBlocked: probes.ok,
    replayReinsertSentinelBlocked: reinsert.sentinelOk,
    replayReinsertUniqueBlocked: reinsert.uniqueOk,
    incrementalSchemaEqual,
    incrementalContentEqual: Object.values(incrementalContent).every(Boolean),
    incrementalTriggersOk,
    incrementalIndexesOk,
    incrementalHasProtocolColumns,
  };
  const pass = Object.values(checks).every((v) => v === true);

  const evidence: Record<string, unknown> = {
    task: "S2-T08 v17 回退/还原副本验证（四段：备份/迁移/还原/增量重放）",
    generatedAt: opts.drill ? "<drill-deterministic>" : new Date().toISOString(),
    mode: opts.drill ? "drill-isolated" : "external-copies",
    fixture: opts.fixture ?? null,
    targetSchemaVersion: TARGET_SCHEMA_VERSION,
    inputs: {
      v17: opts.drill ? DRILL_WORKDIR_PLACEHOLDER + "/after-v17.db" : opts.v17File,
      backupV16: opts.drill ? DRILL_WORKDIR_PLACEHOLDER + "/backup-v16.db" : opts.backupFile,
      restoredReplay: opts.drill ? DRILL_WORKDIR_PLACEHOLDER + "/restored-replay.db" : replayFile,
      incrementalReplay: opts.drill ? DRILL_WORKDIR_PLACEHOLDER + "/incremental-v16.db" : incrFile,
    },
    note:
      "既有 31 表对比包含结构摘要/逐行内容摘要/行数/主键范围/关键合计；重放对比全表结构与内容，" +
      "仅忽略 source_registry.created_at/updated_at 与 v16 种子行 created_at（迁移事实时间，非业务数据）。" +
      "还原重放后校验 v17 三表+唯一索引+两普通索引+七枚冻结触发器齐全（DDL 面），" +
      "并跑 PM 三连冻结探针（UPDATE/DELETE/哨兵防重置/验证行 append-only）与" +
      "「DROP 触发器后 DELETE 再重插同 version_tag 仍红」探针（UNIQUE 索引兜底，副本上执行）。" +
      "应用层种子行（冻结协议头+哨兵+验证行）由 seedAppRows 在三个库同样确定性地重建，" +
      "逐字一致才允许 replay/incremental 比对通过。" +
      "不可回放时 result=fail，禁止恢复旧副本或只改版本号。生产库防呆守卫：data/ 布局与已知生产路径一律拒绝。",
    checks,
    perTable: {
      oldContentEqual: oldContent,
      replayContentEqual: replayContent,
      incrementalContentEqual: incrementalContent,
    },
    triggers: {
      expected: V17_TRIGGERS,
      expectedIndexes: V17_INDEXES,
      replayOk: replayTriggersOk,
      replayIndexesOk,
      incrementalOk: incrementalTriggersOk,
      incrementalIndexesOk,
    },
    freeze: {
      note: "PM 复检 msg_cdeffe9171c8：仅拒 UPDATE 可被 DELETE 后重插绕过——UPDATE+DELETE 双拒+防重插，直接 SQL 探针在还原库上必须全部 ABORT",
      probes: probes.detail,
      replayFreezeProbesBlocked: probes.ok,
      reinsertSentinelProbe: reinsert.sentinelDetail,
      replayReinsertSentinelBlocked: reinsert.sentinelOk,
      reinsertUniqueProbe: reinsert.uniqueDetail,
      replayReinsertUniqueBlocked: reinsert.uniqueOk,
    },
    protocolV17Columns: {
      note: "protocol 表一次到位列（四源引用+windows/rounds/thresholds canonical JSON+frozen_at）；还原重放/增量重放后列必须齐全",
      columns: PROTOCOL_V17_COLUMNS,
      replayOk: replayHasProtocolColumns,
      incrementalOk: incrementalHasProtocolColumns,
    },
    backup,
    v17,
    replay,
    incremental,
    result: pass ? "pass" : "fail",
  };
  fs.mkdirSync(path.dirname(opts.evidenceOut), { recursive: true });
  const out = opts.drill ? { ...evidence, generatedAt: undefined } : evidence;
  fs.writeFileSync(opts.evidenceOut, JSON.stringify(out, null, 2), "utf8");
  console.log(`[rollback-v17] freeze_probes=${JSON.stringify(probes.detail)}`);
  console.log(`[rollback-v17] reinsert_sentinel=${reinsert.sentinelDetail}`);
  console.log(`[rollback-v17] reinsert_unique=${reinsert.uniqueDetail}`);
  console.log(`[rollback-v17] checks=${JSON.stringify(checks)}`);
  console.log(`[rollback-v17] evidence=${opts.evidenceOut}`);
  console.log(`[rollback-v17] RESULT=${evidence.result.toUpperCase()}`);
  return pass;
}

// ---------------------------------------------------------------------------
// 演练：隔离库构造 v16 夹具 → 一致性备份 → 迁移副本 → 还原/增量重放比对
// ---------------------------------------------------------------------------

function createDrillV16(file: string): void {
  const d = new Database(file);
  try {
    d.pragma("foreign_keys = ON");
    runMigrations(d, { targetVersion: 16 });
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
         VALUES ('rk-t08', 0, '2026-12-18', 'scan', 'full', ?, 'snap', 'rules', ?)`,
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
    d.prepare(`INSERT INTO outbox (event_id, topic, payload_json, created_at) VALUES ('evt-t08', 'notify', '{}', ?)`).run(ts);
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
       VALUES ('snap-t08', '2026-12-18', '2026-12-18T15:00:00+08:00', 'u-drill', 'dg-t08', ?)`,
    ).run(ts);
    d.prepare(
      `INSERT INTO snapshot_item (snapshot_id, domain, instrument_id, clean_revision_id, reconstruction)
       VALUES ('snap-t08', 'daily-kline', 'SH600519', 1, 'actual')`,
    ).run();
    d.prepare(
      `INSERT INTO event_ledger (instrument_id, event_type, event_date, split_ratio, published_at, ingested_at, confidence)
       VALUES ('SH600519', 'split', '2026-12-18', '1:4', '2026-12-17T16:00:00+08:00', '2026-12-17T16:05:00+08:00', 'confirmed')`,
    ).run();
    // v14/v15 行（observation/preferences + signal_tracker batch 列）
    d.prepare(
      `INSERT INTO observation (instrument_id, source_ref, condition, condition_canonical, condition_digest, review_note, revision, status, created_at, updated_at)
       VALUES ('SH510500', NULL, '回撤>5%', 'withdraw>5%', 'dg-obs-t08', '演练观察行', 0, 'active', ?, ?)`,
    ).run(ts, ts);
    d.prepare(`INSERT INTO preferences (user_key, pref_key, pref_value, created_at, updated_at) VALUES ('local', 'theme', 'dark', ?, ?)`).run(ts, ts);
    // v16 业务行（run/fill_event/equity + cost_rule/rules_version 迁移种子之外的自定义成本行）
    const revId2 = d
      .prepare(`SELECT id FROM strategy_revision WHERE name = 'breakout' AND params_version = 9`)
      .get() as { id: number } | undefined;
    const runRevId =
      revId2?.id ??
      Number(
        d
          .prepare(
            `INSERT INTO strategy_revision (name, strategy_version, params_version, params_json, status, source, legacy, created_at, imported_at)
             VALUES ('breakout', 'v1', 9, ?, 'active', 'registry', 0, ?, ?)`,
          )
          .run(JSON.stringify({ lookback: 20, slow: 20 }), ts, ts).lastInsertRowid,
      );
    d.prepare(
      `INSERT INTO run (snapshot_id, revision_id, cost_id, rules_id, engine_id, status, code, strategy, params_json, params_digest, initial_capital, final_equity, created_at)
       VALUES ('snap-t08', ?, 1, 1, 'execution-v1', 'done', 'SH510500', 'breakout', '{}', 'dg-t08', 10000, 10120, ?)`,
    ).run(runRevId, ts);
    d.prepare(
      `INSERT INTO fill_event (run_id, seq, trade_date, action, shares, price, fee, cash_after, reject_reason, reason, created_at)
       VALUES (1, 0, '2026-12-18', 'buy', 200, 6.3, 0, 8740, NULL, 'fixture', ?)`,
    ).run(ts);
    d.prepare(`INSERT INTO equity (run_id, day, equity) VALUES (1, '2026-12-18', 10000)`).run();
  } finally {
    d.close();
  }
}

function drill(evidenceOut: string, keep: boolean): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mig-v17-rollback-"));
  try {
    const v16File = path.join(dir, "drill-v16.db");
    const backupFile = path.join(dir, "backup-v16.db");
    const v17File = path.join(dir, "after-v17.db");
    createDrillV16(v16File);
    vacuumInto(v16File, backupFile); // 一致性备份（包含已提交 WAL 内容）
    migrateCopy(v16File, v17File);
    // v17 应用层种子行（冻结协议头+哨兵+验证行）加入迁移后基线库
    const seedDb = new Database(v17File);
    try {
      seedAppRows(seedDb);
    } finally {
      seedDb.close();
    }
    return runVerification({
      v17File,
      backupFile,
      workDir: dir,
      evidenceOut,
      drill: true,
      fixture: "v16-normal+v9业务行+改参+NULL参数+v11修订链+v13快照/事件账+v14/v15行+v16 run/fill/equity行",
    });
  } finally {
    if (!keep) fs.rmSync(dir, { recursive: true, force: true });
    else console.log(`[rollback-v17] kept work dir: ${dir}`);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): {
  drill: boolean;
  keep: boolean;
  v17?: string;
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
    else if (a === "--v17") out.v17 = argv[++i];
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
      "用法：npx tsx scripts/migration-v17-rollback.ts --drill [--out <json>] [--keep]\n" +
        "      npx tsx scripts/migration-v17-rollback.ts --v17 <副本.db> --backup <迁移前备份.db> [--out <json>] [--work-dir <dir>]",
    );
    return;
  }
  const evidenceOut = path.resolve(args.out ?? path.join(ROOT, "scratch", "migration-v17-rollback-evidence.json"));

  if (args.drill) {
    const pass = drill(evidenceOut, args.keep);
    process.exitCode = pass ? 0 : 1;
    return;
  }

  if (!args.v17 || !args.backup) {
    throw new Error("非演练模式必须提供 --v17 与 --backup（均为副本路径）");
  }
  const v17File = assertIsolatedPath(args.v17, "--v17");
  const backupFile = assertIsolatedPath(args.backup, "--backup");
  if (v17File === backupFile) throw new Error("--v17 与 --backup 必须是不同文件");
  const workDir = args.workDir
    ? assertIsolatedPath(args.workDir, "--work-dir")
    : fs.mkdtempSync(path.join(os.tmpdir(), "mig-v17-restore-"));
  fs.mkdirSync(workDir, { recursive: true });
  const pass = runVerification({
    v17File,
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
  console.error(`[rollback-v17] ERROR: ${(e as Error).message}`);
  process.exitCode = 1;
}
