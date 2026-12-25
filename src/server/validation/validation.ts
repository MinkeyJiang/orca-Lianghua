/**
 * S2-T08 · A08 验证框架（validation/validation.ts）
 * ================================
 * POST /api/v2/validations { runIds, protocolId }：
 * - 422 输入不足（runIds 空 / 含非 execution-v1 run / protocolId 不存在）——显式错误码；
 * - 200 → { validationId, status: 'validated'|'insufficient', metrics, reasons }；
 * - insufficient = 样本 21 日 2 回合不足（C08-2），不产生资格；
 * - C08-3 旧资格不能继承：strategy_revision 新 paramsVersion 后旧 validation 引用失配
 *   → 当前资格查不到旧 validation（eligibility() 返回 eligible=false）；
 * - C08-1 canonical digest：同 runIds 三次提交 → events/净值/拒绝序列摘要逐项一致
 *   （canonical 序列化 + SHA-256）；回放端点复算 digest，不一致 = 500（引擎非确定性 bug 暴露）。
 * - validation 行 append-only（DB 触发器 UPDATE/DELETE 双拒，v17）。
 */

import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { canonicalJson } from "../execution/engine.js";

/** 验证输入错误码（显式拒绝，不静默降级） */
export type ValidationErrorCode =
  | "EMPTY_RUN_IDS"
  | "NOT_EXECUTION_V1"
  | "RUN_NOT_FOUND"
  | "PROTOCOL_NOT_FOUND"
  | "INSUFFICIENT_SAMPLE";

export class ValidationError extends Error {
  code: ValidationErrorCode;
  status: number;
  constructor(code: ValidationErrorCode, status: number, message: string) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** run 头（存储形态，验证框架消费面） */
interface RunRow {
  id: number;
  engine_id: string;
  revision_id: number;
  status: string;
  code: string | null;
  strategy: string | null;
  final_equity: number | null;
}

/** 判定输入：run 覆盖的市场日数与买入回合数（从 fill_event/equity 现算，不虚造） */
export interface SampleCoverage {
  days: number;
  rounds: number;
}

/** 单 run 样本覆盖：净值覆盖天数（equity 行数）与买入回合数（fill_event 买入回合=清仓后新买） */
export function runCoverage(db: Database.Database, runId: number): SampleCoverage {
  const days = (db.prepare(`SELECT COUNT(*) AS n FROM equity WHERE run_id = ?`).get(runId) as { n: number }).n;
  const rounds = countBuyRounds(db, runId);
  return { days: Number(days), rounds };
}

/** 买入回合数：fill_event 按 seq 升序，buy（非拒单）在无持仓时开启新回合（与引擎口径一致） */
function countBuyRounds(db: Database.Database, runId: number): number {
  const rows = db
    .prepare(`SELECT action, reject_reason FROM fill_event WHERE run_id = ? ORDER BY seq`)
    .all(runId) as { action: string; reject_reason: string | null }[];
  let rounds = 0;
  let holding = false;
  for (const r of rows) {
    if (r.reject_reason != null) continue; // 拒单不改变持仓状态
    if (r.action === "buy" && !holding) {
      rounds++;
      holding = true;
    } else if (r.action === "sell") {
      holding = false;
    }
  }
  return rounds;
}

/** 验证指标（canonical 序列化后落 metrics_json） */
export interface ValidationMetrics {
  runIds: number[];
  sampleDays: number;
  sampleRounds: number;
  /** 各 run 逐项：finalEquity / days / rounds */
  perRun: { runId: number; finalEquity: number | null; days: number; rounds: number }[];
  /** 三跑一致性校验的输入（回放复算用）：canonical 摘要 */
  digest: string;
}

/**
 * canonical digest（C08-1）：对 runIds 引用的全部 fill_event（events 序列）+ equity（净值序列）
 * + 拒单序列做 canonical 序列化后 SHA-256。同输入必须逐位一致；不一致 = 引擎非确定性。
 */
export function computeValidationDigest(db: Database.Database, runIds: number[]): string {
  const parts: Record<string, unknown> = {};
  for (const runId of runIds) {
    const fills = db
      .prepare(`SELECT seq, trade_date, action, shares, price, fee, cash_after, reject_reason, reason FROM fill_event WHERE run_id = ? ORDER BY seq`)
      .all(runId);
    const equity = db
      .prepare(`SELECT day, equity FROM equity WHERE run_id = ? ORDER BY day`)
      .all(runId);
    const run = db.prepare(`SELECT id, engine_id, strategy, code, final_equity FROM run WHERE id = ?`).get(runId);
    parts[String(runId)] = { run, fills, equity };
  }
  return createHash("sha256").update(canonicalJson(parts)).digest("hex");
}

/**
 * 提交验证（POST /api/v2/validations 业务面）：
 * 前置校验（422 显式错误码）→ 覆盖判定（C08-2）→ 落库（append-only）。
 * 返回 validationId + status + metrics + reasons。
 */
export function submitValidation(
  db: Database.Database,
  input: { runIds: number[]; protocolId: number; now?: string },
): { validationId: number; status: "validated" | "insufficient"; metrics: ValidationMetrics; reasons: string[] } {
  const runIds = input.runIds;
  // 422 输入不足三路（显式错误码，不静默降级）
  if (!Array.isArray(runIds) || runIds.length === 0) {
    throw new ValidationError("EMPTY_RUN_IDS", 422, "runIds 为空——验证至少需要 1 个 execution-v1 run（输入不足，不产生资格）");
  }
  const protocol = db.prepare(`SELECT id FROM protocol WHERE id = ?`).get(input.protocolId);
  if (!protocol) {
    throw new ValidationError("PROTOCOL_NOT_FOUND", 422, `protocolId 不存在：${input.protocolId}——验证必须引用冻结协议（输入不足）`);
  }
  const runs: RunRow[] = [];
  for (const runId of runIds) {
    const row = db.prepare(`SELECT id, engine_id, revision_id, status, code, strategy, final_equity FROM run WHERE id = ?`).get(runId) as RunRow | undefined;
    if (!row) {
      throw new ValidationError("RUN_NOT_FOUND", 422, `runId 不存在：${runId}（输入不足）`);
    }
    if (row.engine_id !== "execution-v1") {
      throw new ValidationError("NOT_EXECUTION_V1", 422, `runId ${runId} 非 execution-v1（engine=${row.engine_id}）——A08 只验证统一撮合引擎 run`);
    }
    runs.push(row);
  }
  // C08-2：样本 21 日 2 回合——聚合全部 run 的覆盖（净值天数取最大单 run 覆盖、
  // 回合数取合计；不足即 insufficient，不产生资格）
  const perRun = runs.map((r) => {
    const cov = runCoverage(db, r.id);
    return { runId: r.id, finalEquity: r.final_equity, days: cov.days, rounds: cov.rounds };
  });
  const sampleDays = Math.max(0, ...perRun.map((p) => p.days));
  const sampleRounds = perRun.reduce((acc, p) => acc + p.rounds, 0);
  const digest = computeValidationDigest(db, runIds);
  const reasons: string[] = [];
  let status: "validated" | "insufficient" = "validated";
  if (sampleDays < 21) {
    reasons.push(`样本不足：净值覆盖 ${sampleDays} 日 < 21 日（C08-2）`);
  }
  if (sampleRounds < 2) {
    reasons.push(`样本不足：买入回合 ${sampleRounds} < 2（C08-2）`);
  }
  if (reasons.length > 0) status = "insufficient";
  const metrics: ValidationMetrics = { runIds, sampleDays, sampleRounds, perRun, digest };
  const createdAt = input.now ?? new Date().toISOString();
  const tx = db.transaction(() => {
    const r = db
      .prepare(
        `INSERT INTO validation (run_ids_json, protocol_id, status, metrics_json, reasons_json, digest, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        canonicalJson(runIds),
        input.protocolId,
        status,
        canonicalJson(metrics),
        canonicalJson(reasons),
        digest,
        createdAt,
      );
    return Number(r.lastInsertRowid);
  });
  return { validationId: tx(), status, metrics, reasons };
}

/** 验证行读取（GET /api/v2/validations/:id 业务面） */
export function getValidation(db: Database.Database, id: number): {
  id: number;
  runIds: number[];
  protocolId: number;
  status: string;
  metrics: ValidationMetrics | null;
  reasons: string[];
  digest: string | null;
  createdAt: string;
} | null {
  const row = db.prepare(`SELECT * FROM validation WHERE id = ?`).get(id) as
    | { id: number; run_ids_json: string; protocol_id: number; status: string; metrics_json: string | null; reasons_json: string | null; digest: string | null; created_at: string }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    runIds: JSON.parse(row.run_ids_json) as number[],
    protocolId: row.protocol_id,
    status: row.status,
    metrics: row.metrics_json ? (JSON.parse(row.metrics_json) as ValidationMetrics) : null,
    reasons: row.reasons_json ? (JSON.parse(row.reasons_json) as string[]) : [],
    digest: row.digest,
    createdAt: row.created_at,
  };
}

/**
 * 当前资格查询（C08-3 旧资格不能继承）：
 * - validation 行存在且 status=validated，且其引用的每个 run 的 revision 与 registry 当前
 *   paramsVersion 一致 → eligible=true；
 * - 任一 run 的 revision_id 已失配（registry 出新 paramsVersion）→ eligible=false + 原因
 *   （旧 validation 引用失配——「当前资格查不到旧 validation」）。
 * insufficient 的 validation 永不产生资格（C08-2）。
 */
export function eligibility(
  db: Database.Database,
  validationId: number,
  _query: { code?: string; strategy?: string } = {},
): { eligible: boolean; reason: string | null } {
  const v = getValidation(db, validationId);
  if (!v) return { eligible: false, reason: `validationId 不存在：${validationId}` };
  if (v.status !== "validated") {
    return { eligible: false, reason: `validation ${validationId} status=${v.status}（insufficient 不产生资格，C08-2）` };
  }
  for (const runId of v.runIds) {
    const run = db.prepare(`SELECT revision_id FROM run WHERE id = ?`).get(runId) as { revision_id: number } | undefined;
    if (!run) return { eligible: false, reason: `validation ${validationId} 引用的 run ${runId} 不存在` };
    const rev = db.prepare(`SELECT params_version, name FROM strategy_revision WHERE id = ?`).get(run.revision_id) as
      | { params_version: number | null; name: string }
      | undefined;
    if (!rev) return { eligible: false, reason: `run ${runId} 的 strategy_revision 缺失（引用失配）` };
    const st = db.prepare(`SELECT params_version FROM strategies WHERE name = ?`).get(rev.name) as { params_version: number | null } | undefined;
    if (st && st.params_version != null && rev.params_version != null && Number(st.params_version) !== Number(rev.params_version)) {
      return {
        eligible: false,
        reason: `旧资格不能继承（C08-3）：run ${runId} 引用 revision ${run.revision_id}（params_version=${rev.params_version}）与 registry 当前 ${st.params_version} 失配——后验改参旧验证失效`,
      };
    }
  }
  return { eligible: true, reason: null };
}
