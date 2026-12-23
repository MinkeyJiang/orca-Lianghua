/**
 * S1-T06-B · 事件账语义模块（R06「公司行动疑点阻断相应研究」/ C06-1·C06-2 语义侧）
 * =====================================================
 * 纯库，无路由、无业务接线（T06-C 接线）。被 A（snapshotStore）/ C（运行链）消费。
 *
 * 职责（任务书 §2）：
 * 1) 事件登记与疑点阻断：
 *    - 登记公司行动事件（来源=raw_revision 引用，不虚造——source_raw_id 可空但必须
 *      要么给 raw_revision 引用、要么显式 source_provider 登记；两者全空视为无证据，
 *      拒绝登记 422）；
 *    - 疑点阻断键 confidence ∈ confirmed/pending/suspected：
 *      pending/suspected 事件 → 跨事件复权研究 422 阻断（原价查看不受限，05 条款）。
 * 2) 因子缺失阻断（C06-2）：标的在某区间缺因子 → 原价可看（数据域放行）+
 *    复权任务 422 UNAVAILABLE_AT_TIME（reason 明确指向缺失因子区间）。
 * 3) 拆分净值验证夹具（C06-3）：见 adjustFreeze.ts（applyAdjust 消费事件账导出因子）。
 * 4) 修订隔离（C06-1）快照侧语义：见 adjustFreeze.ts freezeAdjustSnapshot。
 *
 * 共享契约（A worker v13 schema，★不得改名——事件语义按此读写）：
 * - event_ledger：instrument_id/event_type(split|dividend|announcement|correction)/
 *   event_date/split_ratio/dividend_per_unit/published_at/ingested_at/source_raw_id/
 *   source_provider/confidence(confirmed|pending|suspected)/notes。
 *
 * 时刻语义（05 条款）：published_at=市场可见；ingested_at=本系统可见；
 * 事件区间研究以 event_date 定位事件日。全部带偏移 ISO 或 YYYY-MM-DD。
 */

import { HttpError } from "../../shared/codes.js";
import type Database from "better-sqlite3";

/** 事件类型枚举（契约锁定） */
export const EVENT_TYPES = ["split", "dividend", "announcement", "correction"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** 疑点阻断键（契约锁定）：pending/suspected 阻断跨事件复权研究 */
export const CONFIDENCES = ["confirmed", "pending", "suspected"] as const;
export type EventConfidence = (typeof CONFIDENCES)[number];

/** 阻断语义的 422 理由码（A06/共用规则：422 规则不满足） */
export type BlockCode =
  | "EVENT_PENDING"        // 疑点事件（pending/suspected）待核 → 跨事件研究封锁
  | "UNAVAILABLE_AT_TIME"; // 因子缺失区间 → 复权任务不可启动（C06-2）

/** 登记入参（与 event_ledger 列一一对应；instrument_id 市场前缀码） */
export interface RegisterEventInput {
  instrumentId: string;
  eventType: EventType;
  /** 除权日/生效日（YYYY-MM-DD） */
  eventDate: string;
  /** 拆分比（如 "1:2"；split 事件建议必填，其它类型可空） */
  splitRatio?: string | null;
  /** 每份派息（元；dividend 事件建议必填） */
  dividendPerUnit?: string | null;
  /** 公告时刻=市场可见（带偏移 ISO，必填） */
  publishedAt: string;
  /** 入库时刻=本系统可见（带偏移 ISO，必填） */
  ingestedAt: string;
  /** 来源=raw_revision 引用（真实源语义：不虚造；与 sourceProvider 二选一必填） */
  sourceRawId?: number | null;
  /** 来源提供方（T05 已登记源语义；hermetic 夹具可显式标注） */
  sourceProvider?: string | null;
  /** 疑点键；缺省 pending（保守：未经核实不进研究） */
  confidence?: EventConfidence;
  notes?: string | null;
}

/** 登记出参（event_ledger 行投影） */
export interface LedgerEvent {
  id: number;
  instrumentId: string;
  eventType: EventType;
  eventDate: string;
  splitRatio: string | null;
  dividendPerUnit: string | null;
  publishedAt: string;
  ingestedAt: string;
  sourceRawId: number | null;
  sourceProvider: string | null;
  confidence: EventConfidence;
  notes: string | null;
}

/** 事件账行（DB 原始） */
interface EventLedgerRow {
  id: number;
  instrument_id: string;
  event_type: string;
  event_date: string;
  split_ratio: string | null;
  dividend_per_unit: string | null;
  published_at: string;
  ingested_at: string;
  source_raw_id: number | null;
  source_provider: string | null;
  confidence: string;
  notes: string | null;
}

function rowToEvent(r: EventLedgerRow): LedgerEvent {
  return {
    id: r.id,
    instrumentId: r.instrument_id,
    eventType: r.event_type as EventType,
    eventDate: r.event_date,
    splitRatio: r.split_ratio,
    dividendPerUnit: r.dividend_per_unit,
    publishedAt: r.published_at,
    ingestedAt: r.ingested_at,
    sourceRawId: r.source_raw_id,
    sourceProvider: r.source_provider,
    confidence: r.confidence as EventConfidence,
    notes: r.notes,
  };
}

/** YYYY-MM-DD 校验（与 quant/data.ts isValidQuantDate 同口径） */
function isValidDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === s;
}

/** 带偏移 ISO 校验（05 条款 3：时刻存带偏移 ISO） */
function isValidOffsetIso(s: string): boolean {
  if (typeof s !== "string") return false;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return false;
  // 必须带偏移（Z 或 ±HH:MM），裸本地时刻不接受
  return /(?:Z|[+-]\d{2}:\d{2})$/.test(s);
}

/**
 * 登记公司行动事件（事件账唯一写入口）。
 * 不虚造：source_raw_id 与 source_provider 全空 → 422（无证据不登记）；
 * confidence 缺省 pending（疑点保守，05：事件待核时封锁跨事件研究）。
 */
export function registerEvent(db: Database.Database, input: RegisterEventInput): LedgerEvent {
  const instrumentId = String(input.instrumentId ?? "").trim().toUpperCase();
  if (!/^(SH|SZ|BJ)\d{6}$/.test(instrumentId)) {
    throw new HttpError(400, `非法的 instrument_id：${input.instrumentId}（应市场前缀+6 位）`);
  }
  if (!(EVENT_TYPES as readonly string[]).includes(input.eventType)) {
    throw new HttpError(400, `非法事件类型：${String(input.eventType)}（应 ${EVENT_TYPES.join("/")}）`);
  }
  if (!isValidDate(input.eventDate)) {
    throw new HttpError(400, `非法 event_date：${String(input.eventDate)}（应 YYYY-MM-DD）`);
  }
  if (!isValidOffsetIso(input.publishedAt)) {
    throw new HttpError(400, `非法 published_at：${String(input.publishedAt)}（应带偏移 ISO）`);
  }
  if (!isValidOffsetIso(input.ingestedAt)) {
    throw new HttpError(400, `非法 ingested_at：${String(input.ingestedAt)}（应带偏移 ISO）`);
  }
  if (new Date(input.ingestedAt).getTime() < new Date(input.publishedAt).getTime()) {
    throw new HttpError(422, `时刻序关系破坏：ingested_at（本系统可见）不得早于 published_at（市场可见）`);
  }
  const confidence: EventConfidence = input.confidence ?? "pending";
  if (!(CONFIDENCES as readonly string[]).includes(confidence)) {
    throw new HttpError(400, `非法 confidence：${String(confidence)}（应 ${CONFIDENCES.join("/")}）`);
  }
  const sourceRawId = input.sourceRawId ?? null;
  const sourceProvider = input.sourceProvider?.trim() || null;
  if (sourceRawId == null && sourceProvider == null) {
    throw new HttpError(422, `事件登记缺来源证据：source_raw_id 与 source_provider 至少一项（不虚造）`);
  }
  if (sourceRawId != null) {
    const raw = db.prepare("SELECT 1 AS x FROM raw_revision WHERE id = ?").get(sourceRawId);
    if (!raw) {
      // 引用的原始修订不存在 = 引用虚造 → 拒绝（05：修订从原始记录追起）
      throw new HttpError(422, `source_raw_id ${sourceRawId} 在 raw_revision 中不存在（不虚造来源引用）`);
    }
  }
  const res = db
    .prepare(
      `INSERT INTO event_ledger
         (instrument_id, event_type, event_date, split_ratio, dividend_per_unit,
          published_at, ingested_at, source_raw_id, source_provider, confidence, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      instrumentId,
      input.eventType,
      input.eventDate,
      input.splitRatio ?? null,
      input.dividendPerUnit ?? null,
      input.publishedAt,
      input.ingestedAt,
      sourceRawId,
      sourceProvider,
      confidence,
      input.notes ?? null,
    );
  const row = db.prepare("SELECT * FROM event_ledger WHERE id = ?").get(res.lastInsertRowid) as EventLedgerRow;
  return rowToEvent(row);
}

/** 某标的事件清单（event_date 升序） */
export function listEvents(db: Database.Database, instrumentId: string): LedgerEvent[] {
  const rows = db
    .prepare("SELECT * FROM event_ledger WHERE instrument_id = ? ORDER BY event_date, id")
    .all(String(instrumentId).trim().toUpperCase()) as EventLedgerRow[];
  return rows.map(rowToEvent);
}

/** 事件日 + 类型定位置信度（无该事件返回 null） */
export function eventConfidenceOf(
  db: Database.Database,
  instrumentId: string,
  eventDate: string,
  eventType: EventType,
): EventConfidence | null {
  const row = db
    .prepare(
      "SELECT confidence FROM event_ledger WHERE instrument_id = ? AND event_date = ? AND event_type = ? ORDER BY id DESC LIMIT 1",
    )
    .get(String(instrumentId).trim().toUpperCase(), eventDate, eventType) as { confidence: string } | undefined;
  return row ? (row.confidence as EventConfidence) : null;
}

// ---------------------------------------------------------------------------
// 疑点阻断键（C06/R06：事件待核时封锁跨事件研究；原价查看不受限）
// ---------------------------------------------------------------------------

export interface CrossEventGateInput {
  instrumentId: string;
  /** 研究区间（YYYY-MM-DD 闭区间） */
  from: string;
  to: string;
  /** 消费方可选下钻：明确排除某事件 id（不常见；缺省全查） */
  excludeEventIds?: number[];
}

export interface GateDecision {
  /** 复权研究是否放行 */
  allowed: boolean;
  /** 原价查看是否放行（恒 true——阻断只限复权研究，05 条款） */
  rawPriceAllowed: boolean;
  /** 阻断时的 HTTP 语义：422 */
  status: 200 | 422;
  /** 阻断理由码 */
  code: BlockCode | null;
  /** 人读理由（阻断时必给；放行为 null） */
  reason: string | null;
  /** 命中的阻断事件（下钻用：原值并列，不虚造） */
  blockingEvents: LedgerEvent[];
}

/** 研究区间是否覆盖事件区间（事件日 ∈ [from, to] 视为跨该事件） */
function covers(from: string, to: string, eventDate: string): boolean {
  return eventDate >= from && eventDate <= to;
}

/**
 * 跨事件复权研究闸门：
 * - 研究区间内存在 pending/suspected 事件 → allowed=false，422 EVENT_PENDING；
 * - 全部 confirmed → 放行；
 * - 原价查看（rawPriceView）不受此闸门限制。
 */
export function gateCrossEventResearch(db: Database.Database, input: CrossEventGateInput): GateDecision {
  const from = String(input.from ?? "");
  const to = String(input.to ?? "");
  if (!isValidDate(from) || !isValidDate(to)) {
    throw new HttpError(400, `非法研究区间：${from}~${to}（应 YYYY-MM-DD）`);
  }
  if (from > to) {
    throw new HttpError(400, `研究区间倒置：from ${from} > to ${to}`);
  }
  const excluded = new Set(input.excludeEventIds ?? []);
  const events = listEvents(db, input.instrumentId).filter((e) => !excluded.has(e.id));
  const blocking = events.filter(
    (e) => e.confidence !== "confirmed" && covers(from, to, e.eventDate),
  );
  if (blocking.length > 0) {
    const ids = blocking.map((e) => `#${e.id}${e.eventType}@${e.eventDate}(${e.confidence})`).join(", ");
    return {
      allowed: false,
      rawPriceAllowed: true,
      status: 422,
      code: "EVENT_PENDING",
      reason: `跨事件复权研究被疑点事件阻断：${ids}（事件待核封锁相应研究；原价查看不受限）`,
      blockingEvents: blocking,
    };
  }
  return { allowed: true, rawPriceAllowed: true, status: 200, code: null, reason: null, blockingEvents: [] };
}

/** 原价查看闸门（C06-2：因子缺失原价可看；疑点事件不影响原价查看） */
export function gateRawPriceView(db: Database.Database, input: CrossEventGateInput): GateDecision {
  // 原价查看不受疑点阻断（05：阻断只限复权研究）。参数校验保留（非法区间仍是请求错误）。
  const from = String(input.from ?? "");
  const to = String(input.to ?? "");
  if (!isValidDate(from) || !isValidDate(to)) {
    throw new HttpError(400, `非法查看区间：${from}~${to}（应 YYYY-MM-DD）`);
  }
  if (from > to) {
    throw new HttpError(400, `查看区间倒置：from ${from} > to ${to}`);
  }
  void db; // 语义上不读事件账（原价与事件疑点解耦）；保留签名供消费方统一闸门形态
  return { allowed: true, rawPriceAllowed: true, status: 200, code: null, reason: null, blockingEvents: [] };
}

// ---------------------------------------------------------------------------
// 因子缺失阻断（C06-2）
// ---------------------------------------------------------------------------

export interface FactorCoverageInput {
  instrumentId: string;
  from: string;
  to: string;
  /**
   * 因子覆盖判定（注入点：A 的 clean_revision 因子域查询 / 夹具替身）。
   * 签名：date → 该日因子域是否有行。真实实现由消费方接 clean_revision；
   * 语义层不直连业务表（红线：不改既有业务文件）。
   */
  hasFactorOn: (date: string) => boolean;
}

export interface FactorCoverageResult {
  ok: boolean;
  missingDates: string[];
}

/** 逐日枚举（YYYY-MM-DD 字典序安全；闰年由 Date 计算） */
function eachDate(from: string, to: string): string[] {
  const out: string[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end; t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * 因子覆盖检查（C06-2 前半）：区间内逐日判因子域行是否存在。
 * 缺失日逐日列出（gap detail 的证据面，不虚造）。
 */
export function checkFactorCoverage(db: Database.Database, input: FactorCoverageInput): FactorCoverageResult {
  const from = String(input.from ?? "");
  const to = String(input.to ?? "");
  if (!isValidDate(from) || !isValidDate(to)) {
    throw new HttpError(400, `非法覆盖区间：${from}~${to}（应 YYYY-MM-DD）`);
  }
  if (from > to) {
    throw new HttpError(400, `覆盖区间倒置：from ${from} > to ${to}`);
  }
  if (typeof input.hasFactorOn !== "function") {
    throw new HttpError(400, "hasFactorOn 覆盖判定必须为函数（注入点）");
  }
  void db; // 覆盖判定经 hasFactorOn 注入；语义层不直连业务表
  const missingDates = eachDate(from, to).filter((d) => !input.hasFactorOn(d));
  return { ok: missingDates.length === 0, missingDates };
}

/**
 * 复权研究闸门（C06-2 后半）：因子齐备 + 无疑点事件 → 放行；
 * 缺因子 → 422 UNAVAILABLE_AT_TIME（reason 指向缺失因子区间）；
 * 疑点事件 → 422 EVENT_PENDING（先于因子检查：研究封锁语义优先）。
 */
export function gateAdjustResearch(
  db: Database.Database,
  input: CrossEventGateInput & FactorCoverageInput,
): GateDecision {
  // 1) 疑点事件先判（事件待核封锁相应研究——R06）
  const eventGate = gateCrossEventResearch(db, {
    instrumentId: input.instrumentId,
    from: input.from,
    to: input.to,
    excludeEventIds: input.excludeEventIds,
  });
  if (!eventGate.allowed) return eventGate;
  // 2) 因子覆盖
  const cov = checkFactorCoverage(db, {
    instrumentId: input.instrumentId,
    from: input.from,
    to: input.to,
    hasFactorOn: input.hasFactorOn,
  });
  if (!cov.ok) {
    return {
      allowed: false,
      rawPriceAllowed: true,
      status: 422,
      code: "UNAVAILABLE_AT_TIME",
      reason: `复权研究不可启动：区间 ${input.from}~${input.to} 内 ${cov.missingDates.length} 日缺因子（缺失日：${cov.missingDates.join(", ")}）；原价查看不受限`,
      blockingEvents: [],
    };
  }
  return { allowed: true, rawPriceAllowed: true, status: 200, code: null, reason: null, blockingEvents: [] };
}
