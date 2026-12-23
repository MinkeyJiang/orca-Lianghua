/**
 * T03-B 批次留痕接线（R03/C03）：scan.ts 调度与写库切 v9 job 表。
 * ================================
 * 前置：T01（时点截断）+ T02（统一入口）+ T03D（v9 六表迁移）。
 *
 * 主管裁定落地（任务书 §1，本文件涉及 ①②③⑤⑦⑧⑨）：
 * ① 一策略一 job：一次 scan 运行（同市场日+范围+触发方式）每策略各建一个 job 行；
 *    strategy_revision_id NOT NULL；运行级聚合不建新表，按 runKey 前缀归组。
 * ② strategy_revision 非 legacy 行 params_version 必须非空：部分唯一索引
 *    idx_strategy_revision_registry_pv_not_null（legacy=0 AND params_version IS NULL 拒绝）。
 * ③ 修订唯一键维持 UNIQUE(name, params_version)；strategy_version 仅追溯列。
 * ⑤ signal_event.revision_id = 所属 job 的 strategy_revision_id（写入时校验一致）。
 * ⑦ exit_obligation 部分唯一：同 signal_id（非空）最多一条未结义务。
 * ⑧ job 七态枚举照 T03D；not_run 是无 job 记录时的查询视图（不入枚举）。
 * ⑨ attempt 从 0 起；parent_job_id 指向根 job；跨日复验=新 runKey 新 job。
 *
 * E04 修复：
 * - 调度依据切 job 表（不再以结果数为零判未跑）；
 * - scan_results 日期整批删插退役：按 job 追加写入（v8 存量行 legacy 标注）；
 * - 同 runKey 同 attempt 幂等返回原 jobId（成功零命中不再被反复调度）；
 * - 单策略重跑=该策略新 attempt（parent=根），不覆盖其他策略 job/signal/旧行；
 * - 两进程同键并发只有一份提交（SQLite 单写方 + 事务内 CAS state_revision）。
 */

import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { HttpError } from "../shared/codes.js";
import type { BacktestStrategy } from "./backtest.js";

/** 本批 job_type/scope 取值 */
export const JOB_TYPE_SCAN = "scan";
export const JOB_SCOPE_FULL = "full";

/** job 七态（裁定⑧） */
export type JobState =
  | "queued"
  | "running"
  | "succeeded"
  | "partial"
  | "failed"
  | "cancelled"
  | "blocked"
  | "interrupted";

/** job 表一行 */
export interface JobRow {
  id: number;
  run_key: string;
  attempt: number;
  state: JobState;
  parent_job_id: number | null;
  market_date: string;
  job_type: string;
  scope: string;
  strategy_revision_id: number;
  snapshot_id: string;
  rule_digest: string;
  lease_owner: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  state_revision: number;
  trace_id: string | null;
  count_planned: number;
  count_excluded: number;
  count_evaluated: number;
  count_missing: number;
  count_failed: number;
  count_signals: number;
  count_exits: number;
  count_unique_securities: number;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  error_class: string | null;
}

/** signal_event 一行 */
export interface SignalEventRow {
  id: number;
  job_id: number;
  seq: number;
  code: string;
  strategy: string;
  revision_id: number | null;
  event_type: "evaluation" | "candidate" | "exit" | "blocked";
  outcome: "excluded" | "evaluated" | "missing" | "failed";
  judgement: string | null;
  reason: string | null;
  raw_event_json: string | null;
  created_at: string;
}

/** 租约时长（崩溃恢复窗口） */
export const LEASE_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// 裁定②/⑦：约束补建（v9 未建的索引在本模块补齐；幂等；不改 strategyRegistry.ts）
// ---------------------------------------------------------------------------

const REV_NONNULL_PV_INDEX = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_strategy_revision_registry_pv_not_null
  ON strategy_revision (name) WHERE legacy = 0 AND params_version IS NULL
`;
const EXIT_OBLIGATION_OPEN_SIGNAL_INDEX = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_exit_obligation_open_signal
  ON exit_obligation (signal_id) WHERE status = 'open' AND signal_id IS NOT NULL
`;

let constraintsEnsured = false;

/** 幂等补建裁定②/⑦索引（重复执行无变化） */
export function ensureJobLedgerConstraints(db: Database.Database): void {
  if (constraintsEnsured) return;
  db.exec(REV_NONNULL_PV_INDEX);
  db.exec(EXIT_OBLIGATION_OPEN_SIGNAL_INDEX);
  constraintsEnsured = true;
}

/** 测试换库后重置（下次使用重新 ensure） */
export function resetJobLedgerConstraintsForTest(): void {
  constraintsEnsured = false;
}

// ---------------------------------------------------------------------------
// strategy_revision：取或建当前修订（裁定②③）
// ---------------------------------------------------------------------------

/**
 * 取（或建）策略当前修订：按 (name, params_version) 唯一（裁定③）。
 * 已有同键行 → 复用（status 跟随 strategies 表当前值）；无则新建
 * （legacy=0, source='registry', params_version NOT NULL——裁定②索引兜底拒绝 NULL）。
 */
export function ensureStrategyRevision(
  db: Database.Database,
  name: string,
  now: string,
): { id: number; name: string; params_version: number; status: string } {
  ensureJobLedgerConstraints(db);
  const stRow = db
    .prepare("SELECT params_json, params_version, status FROM strategies WHERE name = ?")
    .get(name) as
    | { params_json: string | null; params_version: number | null; status: string | null }
    | undefined;
  const pvRaw = stRow?.params_version != null ? Number(stRow.params_version) : 1;
  const pv = Number.isInteger(pvRaw) && pvRaw > 0 ? pvRaw : 1;
  const status = stRow?.status ?? "active";
  const existing = db
    .prepare(
      "SELECT id, name, params_version, status FROM strategy_revision WHERE name = ? AND params_version = ?",
    )
    .get(name, pv) as { id: number; name: string; params_version: number; status: string } | undefined;
  if (existing) {
    if (existing.status !== status) {
      db.prepare("UPDATE strategy_revision SET status = ? WHERE id = ?").run(status, existing.id);
      existing.status = status;
    }
    return existing;
  }
  const res = db
    .prepare(
      `INSERT INTO strategy_revision
         (name, strategy_version, params_version, params_json, status, source, legacy, created_at, imported_at)
       VALUES (?, 'v1', ?, ?, ?, 'registry', 0, ?, ?)`,
    )
    .run(name, pv, stRow?.params_json ?? null, status, now, now);
  return { id: Number(res.lastInsertRowid), name, params_version: pv, status };
}

/** 修订 id → 策略名 */
export function revisionName(db: Database.Database, revisionId: number): string {
  const r = db.prepare("SELECT name FROM strategy_revision WHERE id = ?").get(revisionId) as
    | { name: string }
    | undefined;
  if (!r) throw new HttpError(404, `strategy_revision 不存在：${revisionId}`);
  return r.name;
}

// ---------------------------------------------------------------------------
// runKey 六要素与指纹
// ---------------------------------------------------------------------------

/** 运行时数据面指纹（本批无冻结快照表；截至今日 K 线规模+meta 规模） */
export function snapshotFingerprint(db: Database.Database, marketDate: string): string {
  const kline = db
    .prepare("SELECT COUNT(*) AS n, MAX(updated_at) AS u FROM kline_day WHERE date <= ?")
    .get(marketDate) as { n: number; u: string | null };
  const meta = db.prepare("SELECT COUNT(*) AS n FROM stock_meta").get() as { n: number };
  return `k${kline.n}-${kline.u ?? "none"}-m${meta.n}`;
}

/** risk_rules 生效规则摘要（SHA-256 前 16 位；规则名+参数+启停） */
export function riskRulesDigest(db: Database.Database): string {
  let rows: { name: string; params_json: string | null; enabled: number }[] = [];
  try {
    rows = db.prepare("SELECT name, params_json, enabled FROM risk_rules ORDER BY name").all() as typeof rows;
  } catch {
    rows = [];
  }
  const src = rows.filter((r) => r.enabled === 1).map((r) => `${r.name}=${r.params_json ?? ""}`).join("|");
  return crypto.createHash("sha256").update(src).digest("hex").slice(0, 16);
}

/** runKey：市场日|类型|范围|revN|快照指纹|规则摘要（六要素） */
export function buildRunKey(parts: {
  marketDate: string;
  jobType: string;
  scope: string;
  strategyRevisionId: number;
  snapshotId: string;
  ruleDigest: string;
}): string {
  return [
    parts.marketDate,
    parts.jobType,
    parts.scope,
    `rev${parts.strategyRevisionId}`,
    parts.snapshotId,
    parts.ruleDigest,
  ].join("|");
}

// ---------------------------------------------------------------------------
// job 建立（裁定①⑨：一策略一 job，attempt 0 起，同 runKey 幂等）
// ---------------------------------------------------------------------------

/**
 * 一次 scan 运行 → 每策略一个 job 行（事务内建齐）。
 * 同 runKey（六要素全同）已存在 → 返回既有 job（幂等：成功零命中只调度一次）。
 * snapshot 指纹入 runKey：数据面变化后重跑 = 新 runKey 新 job（不沿用）。
 * T06-C ②：调用方可传 opts.snapshotId（runScan 冻结后的真 snapshotId，snap-* 格式）
 * 取代运行时指纹；缺省仍用 snapshotFingerprint（t03b 直调路径不变）。
 */
export function ensureJobsForRun(
  db: Database.Database,
  marketDate: string,
  strategies: BacktestStrategy[],
  opts: { jobType?: string; traceId?: string; now?: string; snapshotId?: string } = {},
): Map<BacktestStrategy, JobRow> {
  const now = opts.now ?? new Date().toISOString();
  const jobType = opts.jobType ?? JOB_TYPE_SCAN;
  ensureJobLedgerConstraints(db);
  const out = new Map<BacktestStrategy, JobRow>();
  const tx = db.transaction(() => {
    const snapshotId = opts.snapshotId ?? snapshotFingerprint(db, marketDate);
    const ruleDigest = riskRulesDigest(db);
    for (const strategy of strategies) {
      const rev = ensureStrategyRevision(db, strategy, now);
      const runKey = buildRunKey({
        marketDate,
        jobType,
        scope: JOB_SCOPE_FULL,
        strategyRevisionId: rev.id,
        snapshotId,
        ruleDigest,
      });
      const existing = db
        .prepare("SELECT * FROM job WHERE run_key = ? ORDER BY attempt ASC LIMIT 1")
        .get(runKey) as JobRow | undefined;
      if (existing) {
        out.set(strategy, existing);
        continue;
      }
      const res = db
        .prepare(
          `INSERT INTO job (run_key, attempt, state, parent_job_id, market_date, job_type, scope,
             strategy_revision_id, snapshot_id, rule_digest, trace_id, created_at)
           VALUES (?, 0, 'queued', NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(runKey, marketDate, jobType, JOB_SCOPE_FULL, rev.id, snapshotId, ruleDigest, opts.traceId ?? null, now);
      out.set(strategy, db.prepare("SELECT * FROM job WHERE id = ?").get(Number(res.lastInsertRowid)) as JobRow);
    }
  });
  tx();
  return out;
}

// ---------------------------------------------------------------------------
// 租约与并发（两进程同键并发只有一份提交）
// ---------------------------------------------------------------------------

/**
 * 认领 job：queued/interrupted → running（写租约）。CAS：WHERE state_revision=读取值
 * AND state IN (queued,interrupted)——0 行即他方已动。他方有效租约期内 → null。
 */
export function claimJob(
  db: Database.Database,
  jobId: number,
  workerId: string,
  now: string = new Date().toISOString(),
): JobRow | null {
  const row = db.prepare("SELECT * FROM job WHERE id = ?").get(jobId) as JobRow | undefined;
  if (!row) return null;
  if (row.state !== "queued" && row.state !== "interrupted") return null;
  const leaseHeld =
    row.lease_owner != null &&
    row.lease_owner !== workerId &&
    row.lease_expires_at != null &&
    row.lease_expires_at > now;
  if (leaseHeld) return null;
  const leaseUntil = new Date(Date.parse(now) + LEASE_MS).toISOString();
  const res = db
    .prepare(
      `UPDATE job SET state = 'running', lease_owner = ?, lease_expires_at = ?, heartbeat_at = ?,
         state_revision = state_revision + 1, started_at = COALESCE(started_at, ?)
       WHERE id = ? AND state_revision = ? AND state IN ('queued', 'interrupted')`,
    )
    .run(workerId, leaseUntil, now, now, jobId, row.state_revision);
  if (res.changes === 0) return null; // CAS 失败：只有一份认领成功
  return db.prepare("SELECT * FROM job WHERE id = ?").get(jobId) as JobRow;
}

/** 根 job（parent 链顶；裁定⑨） */
export function rootJobOf(db: Database.Database, job: JobRow): JobRow {
  let cur = job;
  while (cur.parent_job_id != null) {
    const p = db.prepare("SELECT * FROM job WHERE id = ?").get(cur.parent_job_id) as JobRow | undefined;
    if (!p) break;
    cur = p;
  }
  return cur;
}

/**
 * 崩溃恢复：根 job 租约已过期（或 interrupted）→ 建新 attempt（parent=根，裁定⑨），
 * 新行 queued 归新 worker；旧 attempt 行保留（审计，不覆盖）。
 * 未过期租约不可抢占 → 返回 null。
 */
export function retryExpiredJob(
  db: Database.Database,
  jobId: number,
  workerId: string,
  now: string = new Date().toISOString(),
): JobRow | null {
  const row = db.prepare("SELECT * FROM job WHERE id = ?").get(jobId) as JobRow | undefined;
  if (!row) return null;
  const root = rootJobOf(db, row);
  const expired =
    root.state === "running" && root.lease_expires_at != null && root.lease_expires_at <= now;
  if (!expired && root.state !== "interrupted") return null;
  return newAttempt(db, root.id, workerId, now);
}

/** 同 runKey 建新 attempt（parent=根 job；旧 attempt 保留） */
const newAttempt = newAttemptImpl;

function newAttemptImpl(db: Database.Database, rootId: number, workerId: string, now: string): JobRow | null {
  const root = db.prepare("SELECT * FROM job WHERE id = ?").get(rootId) as JobRow | undefined;
  if (!root) return null;
  const maxA = db
    .prepare("SELECT MAX(attempt) AS m FROM job WHERE run_key = ?")
    .get(root.run_key) as { m: number | null };
  const nextAttempt = (maxA.m ?? -1) + 1;
  const res = db
    .prepare(
      `INSERT INTO job (run_key, attempt, state, parent_job_id, market_date, job_type, scope,
         strategy_revision_id, snapshot_id, rule_digest, lease_owner, trace_id, created_at)
       SELECT run_key, ?, 'queued', ?, market_date, job_type, scope, strategy_revision_id,
         snapshot_id, rule_digest, ?, trace_id, ?
       FROM job WHERE id = ?`,
    )
    .run(nextAttempt, root.id, workerId, now, root.id);
  return db.prepare("SELECT * FROM job WHERE id = ?").get(Number(res.lastInsertRowid)) as JobRow;
}

// ---------------------------------------------------------------------------
// 终态提交（CAS + 租约校验：两进程同键并发只有一份提交）
// ---------------------------------------------------------------------------

/** 终态计数（对账：planned = excluded + evaluated + missing + failed） */
export interface JobCounts {
  planned: number;
  excluded: number;
  evaluated: number;
  missing: number;
  failed: number;
  signals: number;
  exits: number;
  uniqueSecurities: number;
}

/**
 * 终态提交：CAS（state_revision）+ 租约（lease_owner）双重校验；
 * 旧 worker（租约已转移）提交 → 409。
 */
export function completeJob(
  db: Database.Database,
  jobId: number,
  workerId: string,
  finalState: "succeeded" | "partial" | "failed" | "cancelled",
  counts: JobCounts,
  now: string = new Date().toISOString(),
): JobRow {
  const row = db.prepare("SELECT * FROM job WHERE id = ?").get(jobId) as JobRow | undefined;
  if (!row) throw new HttpError(404, `job 不存在：${jobId}`);
  if (row.lease_owner !== workerId) {
    throw new HttpError(409, `job ${jobId} 租约不属于 ${workerId}（旧 worker 不能覆盖新租约）`);
  }
  const res = db
    .prepare(
      `UPDATE job SET state = ?, state_revision = state_revision + 1, ended_at = ?,
         count_planned = ?, count_excluded = ?, count_evaluated = ?, count_missing = ?,
         count_failed = ?, count_signals = ?, count_exits = ?, count_unique_securities = ?
       WHERE id = ? AND state_revision = ? AND lease_owner = ?`,
    )
    .run(
      finalState, now,
      counts.planned, counts.excluded, counts.evaluated, counts.missing, counts.failed,
      counts.signals, counts.exits, counts.uniqueSecurities,
      jobId, row.state_revision, workerId,
    );
  if (res.changes === 0) {
    throw new HttpError(409, `job ${jobId} CAS 失败：状态已被其他 worker 推进（旧 worker 不能覆盖新租约）`);
  }
  return db.prepare("SELECT * FROM job WHERE id = ?").get(jobId) as JobRow;
}

// ---------------------------------------------------------------------------
// 事件写入（裁定④⑤：计数在 job 聚合；事件 revision_id = job 修订）
// ---------------------------------------------------------------------------

export interface StrategyEventInput {
  code: string;
  eventType: SignalEventRow["event_type"];
  outcome: SignalEventRow["outcome"];
  judgement?: string | null;
  reason?: string | null;
  rawEventJson?: string | null;
}

/** 同事件幂等键：(job_id, code, strategy, event_type, judgement) 已存在 → 跳过 */
function eventExists(
  db: Database.Database,
  jobId: number,
  code: string,
  strategy: string,
  eventType: string,
  judgement: string | null,
): boolean {
  return (
    db
      .prepare(
        `SELECT 1 AS x FROM signal_event
         WHERE job_id = ? AND code = ? AND strategy = ? AND event_type = ?
           AND COALESCE(judgement, '') = COALESCE(?, '') LIMIT 1`,
      )
      .get(jobId, code, strategy, eventType, judgement ?? "") != null
  );
}

/**
 * 单策略 job 事件+终态一次事务提交（裁定①：每策略各自提交，失败只影响该 job）。
 * - 事件 strategy 必须等于 job 修订的策略名（裁定⑤一致性强校验）；
 * - 事件 revision_id = job.strategy_revision_id；
 * - 计数落 job 聚合列（裁定④）；对账 CHECK 由表保证；
 * - 同事件重复投递幂等跳过（重试安全）。
 */
export function commitJobEvents(
  db: Database.Database,
  job: JobRow,
  workerId: string,
  events: StrategyEventInput[],
  counts: { planned: number; excluded: number; evaluated: number; missing: number; failed: number },
  opts: { now?: string } = {},
): { events: number; job: JobRow } {
  const now = opts.now ?? new Date().toISOString();
  const strategy = revisionName(db, job.strategy_revision_id);
  ensureJobLedgerConstraints(db);
  let inserted = 0;
  let signals = 0;
  let exits = 0;
  const uniqueCodes = new Set<string>();
  const tx = db.transaction(() => {
    const maxSeq = db
      .prepare("SELECT COALESCE(MAX(seq), -1) AS m FROM signal_event WHERE job_id = ?")
      .get(job.id) as { m: number };
    let seq = Number(maxSeq.m) + 1;
    const ins = db.prepare(
      `INSERT INTO signal_event
         (job_id, seq, code, strategy, revision_id, event_type, outcome, judgement, reason, raw_event_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of events) {
      // 裁定⑤：事件一律归属 job 的修订（写入时统一 revision 与 strategy，不接调用方值）
      if (eventExists(db, job.id, e.code, strategy, e.eventType, e.judgement ?? null)) continue;
      ins.run(
        job.id, seq, e.code, strategy, job.strategy_revision_id,
        e.eventType, e.outcome, e.judgement ?? null, e.reason ?? null, e.rawEventJson ?? null, now,
      );
      seq += 1;
      inserted += 1;
      if (e.eventType === "candidate") signals += 1;
      if (e.eventType === "exit") exits += 1;
      if (e.outcome === "evaluated" || e.outcome === "excluded") uniqueCodes.add(e.code);
    }
  });
  tx();
  const finalState: "succeeded" | "partial" = counts.failed > 0 ? "partial" : "succeeded";
  const job2 = completeJob(db, job.id, workerId, finalState, {
    ...counts,
    signals,
    exits,
    uniqueSecurities: uniqueCodes.size,
  }, now);
  return { events: inserted, job: job2 };
}

// ---------------------------------------------------------------------------
// scan_results：v8 存量 legacy 标注 + 按 job 追加写入（E04：整批删插退役）
// ---------------------------------------------------------------------------

function hasLegacyColumn(db: Database.Database): boolean {
  const cols = (db.prepare("PRAGMA table_info(scan_results)").all() as { name: string }[]).map((c) => c.name);
  return cols.includes("legacy");
}

function ensureLegacyColumn(db: Database.Database): void {
  if (!hasLegacyColumn(db)) {
    db.exec("ALTER TABLE scan_results ADD COLUMN legacy INTEGER NOT NULL DEFAULT 0");
  }
}

/**
 * v8 存量行 legacy 标注（幂等）：无对应 signal_event 的行 = 旧批次 → legacy=1
 * （「旧批次不可验证」逐行标注，对应 09 T01 行）。新写入（本批接线后）行都有事件，不受影响。
 * 返回本次标注行数（重复执行第二次为 0）。
 */
export function markLegacyScanResults(db: Database.Database): number {
  ensureLegacyColumn(db);
  const res = db
    .prepare(
      `UPDATE scan_results SET legacy = 1
       WHERE legacy = 0
         AND NOT EXISTS (
           SELECT 1 FROM signal_event se
           JOIN job j ON j.id = se.job_id
           WHERE se.code = scan_results.code
             AND se.strategy = scan_results.strategy
             AND j.market_date = scan_results.date
         )`,
    )
    .run();
  return res.changes;
}

/**
 * scan_results 追加写入（同批次幂等：同 (date,strategy,code) 已有本批新行则跳过）。
 * 不再 DELETE 同日期旧行；旧行 legacy=1 只读保留。
 * 返回新写入行数。
 */
export function appendScanResults(
  db: Database.Database,
  rows: { date: string; strategy: string; code: string; signal_json: string }[],
  now: string = new Date().toISOString(),
): number {
  if (rows.length === 0) return 0;
  ensureLegacyColumn(db);
  const ins = db.prepare(
    `INSERT INTO scan_results (date, strategy, code, signal_json, created_at, legacy)
     SELECT ?, ?, ?, ?, ?, 0
     WHERE NOT EXISTS (
       SELECT 1 FROM scan_results
       WHERE date = ? AND strategy = ? AND code = ? AND legacy = 0
     )`,
  );
  let added = 0;
  const tx = db.transaction(() => {
    for (const r of rows) {
      const res = ins.run(r.date, r.strategy, r.code, r.signal_json, now, r.date, r.strategy, r.code);
      added += res.changes;
    }
  });
  tx();
  return added;
}

// ---------------------------------------------------------------------------
// 查询视图（A03：succeeded-0 与 not_run 可区分）
// ---------------------------------------------------------------------------

/** 同 runKey 全部 attempt（attempt 升序） */
export function jobAttempts(db: Database.Database, runKey: string): JobRow[] {
  return db.prepare("SELECT * FROM job WHERE run_key = ? ORDER BY attempt ASC").all(runKey) as JobRow[];
}

/** 单 job 查询（无 → null，404 由调用方处理） */
export function getJob(db: Database.Database, id: number): JobRow | null {
  return (db.prepare("SELECT * FROM job WHERE id = ?").get(id) as JobRow | undefined) ?? null;
}

/** 日期组聚合状态：failed/cancelled 优先 → partial → 全 succeeded → running */
function groupState(rows: JobRow[]): JobState {
  if (rows.some((r) => r.state === "failed" || r.state === "cancelled")) return "failed";
  if (rows.some((r) => r.state === "partial")) return "partial";
  if (rows.every((r) => r.state === "succeeded")) return "succeeded";
  return "running";
}

/**
 * 日期查询视图（裁定⑧）：有 job 行 → 聚合状态；无 job 行 → not_run（视图，不入枚举）。
 * strategy 过滤按修订名。
 */
export function jobStateForDate(
  db: Database.Database,
  marketDate: string,
  strategy?: string,
): { state: JobState | "not_run"; jobs: JobRow[] } {
  let rows = db.prepare("SELECT * FROM job WHERE market_date = ? ORDER BY id ASC").all(marketDate) as JobRow[];
  if (strategy) {
    const revs = db.prepare("SELECT id FROM strategy_revision WHERE name = ?").all(strategy) as { id: number }[];
    const ids = new Set(revs.map((r) => r.id));
    rows = rows.filter((j) => ids.has(j.strategy_revision_id));
  }
  if (rows.length === 0) return { state: "not_run", jobs: [] };
  return { state: groupState(rows), jobs: rows };
}

// ---------------------------------------------------------------------------
// 单策略重跑（裁定⑨：新 attempt 引用根 job，不覆盖其他策略）
// ---------------------------------------------------------------------------

/**
 * 单策略重跑：该策略最新根 job 建新 attempt（parent=根，queued），返回新 job。
 * 其他策略的 job/signal/旧行零改动（不删不覆盖）。
 */
export function rerunStrategyJobs(
  db: Database.Database,
  marketDate: string,
  strategy: BacktestStrategy,
  workerId: string,
  now: string = new Date().toISOString(),
): JobRow | null {
  const rev = db
    .prepare("SELECT id FROM strategy_revision WHERE name = ? ORDER BY id DESC LIMIT 1")
    .get(strategy) as { id: number } | undefined;
  if (!rev) return null;
  const root = db
    .prepare(
      `SELECT * FROM job WHERE market_date = ? AND strategy_revision_id = ? AND parent_job_id IS NULL
       ORDER BY id DESC LIMIT 1`,
    )
    .get(marketDate, rev.id) as JobRow | undefined;
  if (!root) return null;
  return newAttemptImpl(db, root.id, workerId, now);
}
