/**
 * S2-T08 · W3 协议冻结与 universe 读取（validation/protocol.ts）
 * ================================
 * 唯一口径来源（冲突时以口径源为准并上报差异，不自行裁决）：
 * - 协议冻结：git commit d3550ea（docs/quant/w3-research-protocol.md v1.0 冻结版）；
 * - protocolId 字面值冻结 = "w3-research-protocol-v1.0"（PM msg_b79cfdd9e112）：
 *   protocol 表 version_tag 与接口校验均用此字面值，精确比对，不另造版本号、不模糊匹配；
 * - w3-universe.json 唯一读取路径 = docs/quant/w3-universe.json（只读；文件未合 main 期间
 *   缺失 → UNIVERSE_FILE_MISSING fail-closed = 预期行为）。schema 参考：w3/w3-universe@aa3bb98
 *   （只许 git show 只读查看；禁止 checkout/merge/拷贝）。
 * - 禁止硬编码 14 只/11 桶清单：代码只持「14 只 / 11 桶」两个计数口径与结构校验，
 *   清单本身全部来自文件。
 */

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { canonicalJson } from "../execution/engine.js";

/** protocolId 字面值冻结（PM msg_b79cfdd9e112）：精确比对，不得另造版本号或模糊匹配 */
export const FROZEN_PROTOCOL_ID = "w3-research-protocol-v1.0";

/** w3-universe.json 仓库路径（只读；文件未合 main 期间缺失=fail-closed 预期） */
export const W3_UNIVERSE_PATH = path.resolve(process.cwd(), "docs", "quant", "w3-universe.json");

/** 协议文档冻结 commit（唯一口径：MinkeyJiang/w3-research-protocol@d3550ea） */
export const PROTOCOL_DOC_COMMIT = "d3550eaeae94e536d03a321cb1526895d416ad68";

/** 桶映射唯一权威文档引用（W2.5 §4.1 报告原文） */
export const BUCKET_MAP_REF = "docs/quant/w2.5-expanded-backtest.md#s4.1";

/** 候选池文档引用（v1.0） */
export const POOL_DOC_REF = "docs/quant/candidate-pool-expanded.md#v1.0";

/** W3 池规模口径（计数，非清单）：14 只 / 11 桶 */
export const W3_POOL_SIZE = 14;
export const W3_BUCKET_COUNT = 11;

/** universe 文件冻结 schema 版本 */
export const W3_UNIVERSE_SCHEMA_VERSION = "1.0";

/** universe 合法 eventStatus 枚举（来源行校验面；清单内容只读文件） */
const EVENT_STATUS_ENUM = ["factor_verified_split", "factor_event_unverified"] as const;

export type UniverseErrorCode =
  | "UNIVERSE_FILE_MISSING"
  | "UNIVERSE_INVALID"
  | "UNIVERSE_INCOMPLETE"
  | "PROTOCOL_ID_MISMATCH";

/** 带错误码的 fail-closed 异常（显式拒绝，不静默降级） */
export class UniverseError extends Error {
  code: UniverseErrorCode;
  constructor(code: UniverseErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** 解析后的 universe（校验通过形态） */
export interface W3Universe {
  schemaVersion: string;
  protocolId: string;
  windowEnd: string;
  bars: number;
  codes: { code: string; bucket: string; eventStatus: string }[];
  buckets: { bucket: string; bucketType: string }[];
  excluded: { code: string; reason: string }[];
  sha256: string;
}

/**
 * 读取并校验 w3-universe.json（冻结接口，PM msg_b79cfdd9e112）：
 * - 文件缺失 → UNIVERSE_FILE_MISSING（文件未合 main 期间=预期行为，fail-closed 拒绝）；
 * - JSON 不可解析 / 结构不合法（schemaVersion≠1.0、缺 generatedFrom/datasetWindow/
 *   buckets/universe/excluded、字段类型错、eventStatus 非枚举、universe 与 excluded 代码
 *   交集、桶归属引用不存在、重复 code、缺 source 来源行）→ UNIVERSE_INVALID；
 * - 14 只 / 11 桶不完整 → UNIVERSE_INCOMPLETE；
 * - protocolId 字面值 ≠ 冻结值 → PROTOCOL_ID_MISMATCH（精确比对）。
 */
export function loadW3Universe(opts: { path?: string; raw?: string } = {}): W3Universe {
  let raw: string;
  if (opts.raw != null) {
    raw = opts.raw;
  } else {
    const file = opts.path ?? W3_UNIVERSE_PATH;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "ENOENT") {
        throw new UniverseError(
          "UNIVERSE_FILE_MISSING",
          `w3-universe.json 缺失（${file}）——文件未合 main（hermes 交付物；合入须走老板放行的合并）；fail-closed 拒绝，不静默降级`,
        );
      }
      throw new UniverseError("UNIVERSE_FILE_MISSING", `w3-universe.json 不可读（${file}）：${e.message ?? err}`);
    }
  }
  const sha256 = createHash("sha256").update(raw).digest("hex");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new UniverseError("UNIVERSE_INVALID", `w3-universe.json 不可解析（非合法 JSON）：${(err as Error).message}`);
  }
  const obj = parsed as Record<string, unknown>;
  // ---- 顶层结构（fail-closed，逐项显式拒绝） ----
  if (obj.schemaVersion !== W3_UNIVERSE_SCHEMA_VERSION) {
    throw new UniverseError("UNIVERSE_INVALID", `结构不合法：schemaVersion 必须 "${W3_UNIVERSE_SCHEMA_VERSION}"，实际 ${JSON.stringify(obj.schemaVersion)}`);
  }
  if (obj.protocolId !== FROZEN_PROTOCOL_ID) {
    throw new UniverseError("PROTOCOL_ID_MISMATCH", `protocolId 必须为冻结字面值 "${FROZEN_PROTOCOL_ID}"（精确比对，不模糊匹配），实际 ${JSON.stringify(obj.protocolId)}`);
  }
  if (!Array.isArray(obj.generatedFrom) || obj.generatedFrom.length === 0) {
    throw new UniverseError("UNIVERSE_INVALID", "结构不合法：generatedFrom 缺失或为空（来源行必须登记）");
  }
  for (const g of obj.generatedFrom as { file?: unknown; version?: unknown; role?: unknown }[]) {
    if (typeof g.file !== "string" || typeof g.version !== "string" || typeof g.role !== "string") {
      throw new UniverseError("UNIVERSE_INVALID", "结构不合法：generatedFrom 项缺 file/version/role（来源行不完整）");
    }
  }
  const dw = obj.datasetWindow as { windowEnd?: unknown; bars?: unknown } | undefined;
  if (!dw || typeof dw.windowEnd !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dw.windowEnd) || typeof dw.bars !== "number" || dw.bars !== 1600) {
    throw new UniverseError("UNIVERSE_INVALID", "结构不合法：datasetWindow 缺失或 windowEnd/bars 非法（固定窗口 1600 根）");
  }
  if (!Array.isArray(obj.buckets) || !Array.isArray(obj.universe) || !Array.isArray(obj.excluded)) {
    throw new UniverseError("UNIVERSE_INVALID", "结构不合法：buckets/universe/excluded 必须为数组");
  }
  // ---- buckets：11 桶逐项（bucket/bucketType/source 齐备） ----
  const bucketNames = new Set<string>();
  for (const b of obj.buckets as Record<string, unknown>[]) {
    if (typeof b.bucket !== "string" || b.bucket.length === 0) {
      throw new UniverseError("UNIVERSE_INVALID", "结构不合法：桶缺 bucket 名");
    }
    if (b.bucketType !== "宽基" && b.bucketType !== "行业") {
      throw new UniverseError("UNIVERSE_INVALID", `结构不合法：桶 ${String(b.bucket)} 的 bucketType 非枚举（宽基/行业）：${JSON.stringify(b.bucketType)}`);
    }
    if (typeof b.source !== "string" || b.source.length === 0) {
      throw new UniverseError("UNIVERSE_INVALID", `结构不合法：桶 ${String(b.bucket)} 缺 source（来源行必须登记）`);
    }
    if (bucketNames.has(b.bucket)) {
      throw new UniverseError("UNIVERSE_INVALID", `结构不合法：重复桶 ${String(b.bucket)}`);
    }
    bucketNames.add(b.bucket);
  }
  // ---- universe：14 只逐项（code/bucket/eventStatus/source） ----
  const seen = new Set<string>();
  const codes: { code: string; bucket: string; eventStatus: string }[] = [];
  for (const u of obj.universe as Record<string, unknown>[]) {
    if (typeof u.code !== "string" || !/^(SH|SZ)\d{6}$/.test(u.code)) {
      throw new UniverseError("UNIVERSE_INVALID", `结构不合法：universe.code 非法（需 SH/SZ+6位）：${JSON.stringify(u.code)}`);
    }
    if (typeof u.bucket !== "string" || !bucketNames.has(u.bucket)) {
      throw new UniverseError("UNIVERSE_INVALID", `结构不合法：${String(u.code)} 桶归属 ${JSON.stringify(u.bucket)} 不在 buckets 内`);
    }
    if (typeof u.eventStatus !== "string" || !(EVENT_STATUS_ENUM as readonly string[]).includes(u.eventStatus)) {
      throw new UniverseError("UNIVERSE_INVALID", `结构不合法：${String(u.code)} eventStatus 非枚举（${EVENT_STATUS_ENUM.join("/")}）：${JSON.stringify(u.eventStatus)}`);
    }
    if (typeof u.source !== "string" || u.source.length === 0) {
      throw new UniverseError("UNIVERSE_INVALID", `结构不合法：${String(u.code)} 缺 source（来源行必须登记）`);
    }
    if (seen.has(u.code)) {
      throw new UniverseError("UNIVERSE_INVALID", `结构不合法：重复标的 ${String(u.code)}`);
    }
    seen.add(u.code);
    codes.push({ code: u.code, bucket: u.bucket, eventStatus: u.eventStatus });
  }
  // ---- excluded：逐项 + 与 universe 零交集 ----
  const excluded: { code: string; reason: string }[] = [];
  for (const e of obj.excluded as Record<string, unknown>[]) {
    if (typeof e.code !== "string" || !/^(SH|SZ)\d{6}$/.test(e.code)) {
      throw new UniverseError("UNIVERSE_INVALID", `结构不合法：excluded.code 非法：${JSON.stringify(e.code)}`);
    }
    if (typeof e.reason !== "string" || e.reason.length === 0) {
      throw new UniverseError("UNIVERSE_INVALID", `结构不合法：excluded ${String(e.code)} 缺 reason`);
    }
    if (seen.has(e.code)) {
      throw new UniverseError("UNIVERSE_INVALID", `结构不合法：${e.code} 同时出现在 universe 与 excluded（互斥被破坏）`);
    }
    excluded.push({ code: e.code, reason: e.reason });
  }
  // ---- 完整性（14 只 / 11 桶；计数口径，清单只读文件） ----
  if (codes.length !== W3_POOL_SIZE) {
    throw new UniverseError("UNIVERSE_INCOMPLETE", `W3 池不完整：须 ${W3_POOL_SIZE} 只，实际 ${codes.length}——fail-closed 拒绝`);
  }
  if (bucketNames.size !== W3_BUCKET_COUNT) {
    throw new UniverseError("UNIVERSE_INCOMPLETE", `W3 桶不完整：须 ${W3_BUCKET_COUNT} 桶，实际 ${bucketNames.size}——fail-closed 拒绝`);
  }
  // 每桶至少 1 只
  for (const name of bucketNames) {
    if (!codes.some((c) => c.bucket === name)) {
      throw new UniverseError("UNIVERSE_INCOMPLETE", `桶 ${name} 无归属标的（11 桶不完整）`);
    }
  }
  const buckets = (obj.buckets as { bucket: string; bucketType: string }[]).map((b) => ({ bucket: b.bucket, bucketType: b.bucketType }));
  return {
    schemaVersion: obj.schemaVersion as string,
    protocolId: obj.protocolId as string,
    windowEnd: dw.windowEnd as string,
    bars: dw.bars as number,
    codes,
    buckets,
    excluded,
    sha256,
  };
}

/** ensureProtocolFrozen 输入（四源引用齐备） */
export interface ProtocolFreezeInput {
  versionTag: string;
  poolDocRef: string;
  bucketMapRef: string;
  universeJsonSha256: string;
  protocolDocCommit: string;
  windowsJson: string;
  roundsJson: string;
  thresholdsJson: string;
  frozenAt: string;
}

export interface ProtocolFreezeResult {
  id: number;
  created: boolean;
}

/**
 * 首建冻结协议头（幂等）：同 versionTag 已存在 → 返回原行（不重插、不更新）。
 * 首建在同一事务内：插入 protocol 行 + 置位冻结哨兵（protocol_freeze_guard）——
 * 此后任何 INSERT（含「DELETE 后重插」）被 DB 触发器拒绝（PM 强化口径）。
 * versionTag 必须为冻结字面值（精确比对，不另造版本号）。
 */
export function ensureProtocolFrozen(db: Database.Database, input: ProtocolFreezeInput): ProtocolFreezeResult {
  if (input.versionTag !== FROZEN_PROTOCOL_ID) {
    throw new UniverseError(
      "PROTOCOL_ID_MISMATCH",
      `protocol versionTag 必须为冻结字面值 "${FROZEN_PROTOCOL_ID}"（精确比对），收到 ${JSON.stringify(input.versionTag)}`,
    );
  }
  const existing = db.prepare(`SELECT id FROM protocol WHERE version_tag = ?`).get(input.versionTag) as { id: number } | undefined;
  if (existing) return { id: Number(existing.id), created: false };
  const guardFrozen = db.prepare(`SELECT COALESCE(MAX(frozen), 0) AS f FROM protocol_freeze_guard`).get() as { f: number };
  if (Number(guardFrozen.f) === 1) {
    // 哨兵已置位但行不在（异常态：行被物理删除过）——fail-closed，拒绝重建
    throw new UniverseError("UNIVERSE_INVALID", "protocol 冻结哨兵已置位但版本行缺失——异常态拒绝重建（防「DELETE 后重插」）");
  }
  const tx = db.transaction(() => {
    const r = db
      .prepare(
        `INSERT INTO protocol (version_tag, pool_doc_ref, bucket_map_ref, universe_json_sha256,
           protocol_doc_commit, windows_json, rounds_json, thresholds_json, frozen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.versionTag, input.poolDocRef, input.bucketMapRef, input.universeJsonSha256, input.protocolDocCommit, input.windowsJson, input.roundsJson, input.thresholdsJson, input.frozenAt);
    const id = Number(r.lastInsertRowid);
    db.prepare(`INSERT INTO protocol_freeze_guard (id, frozen, frozen_at) VALUES (1, 1, ?)`).run(input.frozenAt);
    return id;
  });
  return { id: tx(), created: true };
}

/** 按 id 读协议头（不存在 → null） */
export function getProtocol(db: Database.Database, id: number): Record<string, unknown> | null {
  const row = db.prepare(`SELECT * FROM protocol WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  return row ?? null;
}

/**
 * 冻结协议头输入（协议四源引用——运行时组装，不预生成）：
 * - versionTag = universe.protocolId（冻结字面值，loadW3Universe 已精确比对）；
 * - universeJsonSha256 = 「当时读到的文件内容」现算 SHA-256（loadW3Universe 透传，
 *   不从别处抄、不预生成）；
 * - windows/rounds/thresholds canonical 序列化（冻结口径：1600 根止于 universe.windowEnd；
 *   样本 21 日 2 回合；判定线 1.0%/10%/2.13%）。
 */
export function defaultProtocolInput(universe: W3Universe, frozenAt: string): ProtocolFreezeInput {
  return {
    versionTag: universe.protocolId, // = FROZEN_PROTOCOL_ID
    poolDocRef: POOL_DOC_REF,
    bucketMapRef: BUCKET_MAP_REF,
    universeJsonSha256: universe.sha256,
    protocolDocCommit: PROTOCOL_DOC_COMMIT,
    windowsJson: canonicalJson([{ windowEnd: universe.windowEnd, bars: universe.bars }]),
    roundsJson: canonicalJson({ main: ["ma_cross", "breakout"], sampleDays: 21, sampleRounds: 2 }),
    thresholdsJson: canonicalJson({ usableGeoMonthlyPct: 1.0, usableMaxDdPct: 10, passGeoMonthlyPct: 2.13 }),
    frozenAt,
  };
}
