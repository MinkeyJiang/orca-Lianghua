/**
 * S1-T12 · 观察模块存储/逻辑层（observation/store.ts）
 * ================================
 * 07 A12 + C12 + 05 留存语义：
 * - createObservation：创建观察；同 instrument+condition（canonical 摘要）已有 active 行
 *   → 返回原记录（created=false，不重复建）；归档行不阻塞新观察；
 * - listObservations：列表 + status/instrument 过滤；
 * - getObservation / updateObservation（note/review_note/status；过期只读——
 *   expires_at < now 的行 PATCH 拒绝 409 EXPIRED_READ_ONLY）；
 * - archiveObservation：留存归档（不删行，条件/来源/创建时间不变）；
 * - listReviewDue：到期条件复核提示（只读；到期只出现提示，不触发扫描——C12）。
 *
 * 红线（C12）：本模块零 watchlist 表写入；零 scan_results/scan_jobs/job 写入；
 * 不读写 risk_rules（规则写权限独立）。
 */

import type Database from "better-sqlite3";
import { HttpError, normalizeCode } from "../../shared/codes.js";
import { canonicalCondition, conditionDigestOf, validateCondition } from "./condition.js";

/** observation 一行（DB 形态） */
interface ObservationRow {
  id: number;
  instrument_id: string;
  source_ref: string | null;
  condition: string;
  condition_canonical: string;
  condition_digest: string;
  expires_at: string | null;
  review_note: string | null;
  revision: number;
  status: "active" | "archived";
  created_at: string;
  updated_at: string;
}

/** API 形态（camelCase，v2 信封 data） */
export interface ObservationItem {
  id: number;
  instrumentId: string;
  sourceRef: string | null;
  condition: unknown;
  conditionDigest: string;
  expiresAt: string | null;
  /** 备注（创建时写入；PATCH 可改——列名 review_note） */
  note: string | null;
  revision: number;
  status: "active" | "archived";
  createdAt: string;
  updatedAt: string;
  /** 重复条件命中既有行时 false（新建 true） */
  created?: boolean;
}

export interface CreateObservationInput {
  instrumentId: string;
  condition: unknown;
  sourceRef?: string | null;
  expiresAt?: string | null;
  note?: string | null;
}

export interface ListObservationsFilter {
  status?: "active" | "archived";
  instrumentId?: string;
}

/** store 依赖（注入式；hermetic 测试传 :memory: 夹具库 + 固定时钟） */
export interface ObservationStoreDeps {
  now?: () => string;
}

function rowToObservation(r: ObservationRow): ObservationItem {
  let condition: unknown = null;
  try {
    condition = JSON.parse(r.condition);
  } catch {
    condition = null; // 库内行由本模块写入，损坏时不虚造（原样返回 null）
  }
  return {
    id: r.id,
    instrumentId: r.instrument_id,
    sourceRef: r.source_ref,
    condition,
    conditionDigest: r.condition_digest,
    expiresAt: r.expires_at,
    note: r.review_note,
    revision: r.revision,
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    created: true,
  };
}

/** 是否已过期（expires_at 非空且 < now） */
export function isExpired(row: Pick<ObservationRow, "expires_at">, nowIso: string): boolean {
  if (!row.expires_at) return false;
  const t = Date.parse(row.expires_at);
  if (Number.isNaN(t)) return false; // 库内异常值不虚判过期（显式非到期）
  return t < Date.parse(nowIso);
}

/**
 * 创建观察（A12 POST）：
 * - 代码规范化（非法 400）；
 * - 条件结构校验（未知 kind/缺参数/坏类型/未知字段 → 400 INVALID_CONDITION）；
 * - 重复条件：同 instrument+condition 已有 active 行 → 返回原记录（created=false）；
 *   归档行不阻塞重建（重复条件语义只对 active 生效）。
 */
export function createObservation(
  db: Database.Database,
  input: CreateObservationInput,
  deps: ObservationStoreDeps = {},
): ObservationItem {
  const now = deps.now ?? (() => new Date().toISOString());
  const norm = normalizeCode(input.instrumentId);
  if (!norm) {
    throw new HttpError(400, "无效的标的代码，示例：SH510500 / SZ000651 / HK00700 / USAAPL");
  }
  const sourceRef = input.sourceRef == null ? null : String(input.sourceRef).trim() || null;
  const expiresAt = input.expiresAt == null ? null : String(input.expiresAt).trim() || null;
  if (expiresAt != null && Number.isNaN(Date.parse(expiresAt))) {
    throw new HttpError(400, "无效的 expires_at（ISO 8601 时刻，如 2026-12-31T15:00:00+08:00）");
  }
  const note = input.note == null ? null : String(input.note).trim() || null;

  // 条件结构校验（非法条件 400；无证据来源/非法字段在此拦）
  const { canonical } = validateCondition(input.condition);
  const digest = conditionDigestOf(input.condition);

  // 重复条件返回原记录：同 instrument + 同 canonical 摘要的 active 行
  const existing = db
    .prepare(
      `SELECT * FROM observation
       WHERE instrument_id = ? AND condition_digest = ? AND status = 'active'
       LIMIT 1`,
    )
    .get(norm.code, digestOf(input.condition)) as ObservationRow | undefined;
  if (existing) {
    const hit = rowToObservation(existing);
    hit.created = false;
    return hit;
  }

  const nowStr = now();
  const info = db
    .prepare(
      `INSERT INTO observation
         (instrument_id, source_ref, condition, condition_canonical, condition_digest,
          expires_at, review_note, revision, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)`,
    )
    .run(
      norm.code,
      sourceRef,
      JSON.stringify(input.condition ?? null),
      canonical,
      digestOf(input.condition),
      expiresAt,
      note ?? null,
      nowStr,
      nowStr,
    );
  const row = db.prepare(`SELECT * FROM observation WHERE id = ?`).get(Number(info.lastInsertRowid)) as ObservationRow;
  return rowToObservation(row);
}

// condition.ts 导出名统一（避免重复实现）
import { conditionDigestOf as digestOf } from "./condition.js";

export type { ObservationRow };

/** 列表（A12 GET）：status / instrumentId 过滤；active 在前、新创建在前 */
export function listObservations(
  db: Database.Database,
  filter: ListObservationsFilter = {},
): ObservationItem[] {
  const clauses: string[] = [];
  const params: (string)[] = [];
  if (filter.status != null) {
    if (filter.status !== "active" && filter.status !== "archived") {
      throw new HttpError(400, `无效的状态过滤：${String(filter.status)}（active|archived）`);
    }
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.instrumentId != null && String(filter.instrumentId).trim() !== "") {
    const norm = normalizeCode(String(filter.instrumentId));
    if (!norm) throw new HttpError(400, "无效的标的代码");
    clauses.push("instrument_id = ?");
    params.push(norm.code);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(
      `SELECT * FROM observation ${where} ORDER BY
       CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC, id DESC`,
    )
    .all(...params) as ObservationRow[];
  return rows.map(rowToObservation);
}

/** 单条读取；不存在返回 null */
export function getObservation(db: Database.Database, id: number): ObservationItem | null {
  const row = db.prepare(`SELECT * FROM observation WHERE id = ?`).get(Number(id)) as ObservationRow | undefined;
  return row ? rowToObservation(row) : null;
}

/** PATCH 输入：note 局部更新；action='archive' 归档 */
export interface UpdateObservationPatch {
  note?: string;
  action?: "archive";
}

/**
 * 更新/归档（A12 PATCH）：
 * - 过期只读：expires_at < now 的行拒绝（409 EXPIRED_READ_ONLY），零写入；
 * - 404 OBSERVATION_NOT_FOUND；空更新 400；
 * - 每次成功 PATCH revision +1（乐观留痕）。
 */
export function updateObservation(
  db: Database.Database,
  id: number,
  patch: UpdateObservationPatch,
  deps: ObservationStoreDeps = {},
): ObservationItem | null {
  const now = deps.now ?? (() => new Date().toISOString());
  const row = db.prepare(`SELECT * FROM observation WHERE id = ?`).get(Number(id)) as ObservationRow | undefined;
  if (!row) return null;
  if (isExpired(row, now())) {
    throw new HttpError(409, `EXPIRED_READ_ONLY：观察条件已过期（${row.expires_at}），到期只读不可修改`);
  }
  const hasNote = patch.note !== undefined;
  const isArchive = patch.action === "archive";
  if (!hasNote && !isArchive) {
    throw new HttpError(400, "空更新：PATCH 需要 note / action=archive 至少一项");
  }
  const next = {
    note: hasNote ? String(patch.note ?? "").trim() : row.review_note,
    status: isArchive ? ("archived" as const) : row.status,
  };
  db.prepare(
    `UPDATE observation
     SET review_note = ?, status = ?, revision = revision + 1, updated_at = ?
     WHERE id = ?`,
  ).run(next.note, next.status, now(), row.id);
  return getObservation(db, row.id);
}

/** 归档（留存语义：只改 status/updated_at/revision；条件/来源/创建时间不变） */
export function archiveObservation(db: Database.Database, id: number, deps: ObservationStoreDeps = {}): ObservationItem | null {
  const now = deps.now ?? (() => new Date().toISOString());
  const row = db.prepare(`SELECT * FROM observation WHERE id = ?`).get(Number(id)) as ObservationRow | undefined;
  if (!row) return null;
  if (isExpired(row, now())) {
    throw new HttpError(409, `EXPIRED_READ_ONLY：观察条件已过期（${row.expires_at}），到期只读（归档请走复核流程）`);
  }
  db.prepare(`UPDATE observation SET status = 'archived', revision = revision + 1, updated_at = ? WHERE id = ?`).run(now(), row.id);
  return getObservation(db, row.id);
}

/**
 * 到期复核提示（C12：到期只出现复核任务提示）：
 * 只读查询 active 且 expires_at <= now 的行——不改 status、不写任何表、不触发扫描。
 */
export function listReviewDue(
  db: Database.Database,
  opts: { now?: () => string } = {},
): ObservationItem[] {
  const now = (opts.now ?? (() => new Date().toISOString()))();
  const rows = db
    .prepare(
      `SELECT * FROM observation
       WHERE status = 'active' AND expires_at IS NOT NULL
       ORDER BY expires_at ASC, id ASC`,
    )
    .all() as ObservationRow[];
  return rows.filter((r) => isExpired(r, now)).map(rowToObservation);
}
