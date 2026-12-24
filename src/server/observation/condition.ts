/**
 * S1-T12 · 观察条件结构：canonical 化、校验、摘要（观察模块本体共享件）
 * ================================
 * 07 A12「非法条件 400」+ 任务书 §1.6：
 * - canonicalCondition：递归按键排序的稳定 JSON 表示——同语义条件键序不同视为同一条件
 *   （重复条件返回原记录的判定基础；与 strategies params canonical 同口径）；
 * - validateCondition：条件结构校验（无证据来源/非法字段→400 语义，HttpError(400)）。
 *   已知 kind 全集（白名单）：price_above / price_below / pct_change_within_days /
 *   volume_above / note_only——参数结构逐一校验（类型/有限性/正值域）。
 * - conditionDigest：canonical(condition) SHA-256（observation.condition_digest）。
 *
 * 本模块零 IO（无 db/网络）：纯函数，供 store/routes 复用。
 */

import crypto from "node:crypto";
import { HttpError } from "../../shared/codes.js";

/** 观察条件已知 kind 全集（自选观察面板可表达的条件类型；07 A12 条件域） */
export const OBSERVATION_CONDITION_KINDS = [
  "price_above",
  "price_below",
  "pct_change_within_days",
  "volume_above",
  "note_only",
] as const;

export type ObservationConditionKind = (typeof OBSERVATION_CONDITION_KINDS)[number];

/**
 * 递归按键排序的稳定 JSON 序列化（canonical JSON）。
 * 对象键顺序不同不视为条件变化；数组保持顺序（语义有序）。
 */
export function canonicalCondition(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalCondition).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalCondition(obj[k])}`)
    .join(",")}}`;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function requireNumber(c: Record<string, unknown>, key: string, opts: { min?: number; max?: number; integer?: boolean }, errors: string[]): void {
  const v = c[key];
  if (!isFiniteNumber(v)) {
    errors.push(`参数 ${key} 必须是有限数字`);
    return;
  }
  if (opts.integer && !Number.isInteger(v)) {
    errors.push(`参数 ${key} 必须是整数`);
    return;
  }
  if (opts.min !== undefined && v < opts.min) errors.push(`参数 ${key} 不得小于 ${opts.min}`);
  if (opts.max !== undefined && v > opts.max) errors.push(`参数 ${key} 不得大于 ${opts.max}`);
}

/** 无未知键守卫：条件对象除 kind/已知参数外不得携带其他字段（防脏字段入库） */
function rejectUnknownKeys(c: Record<string, unknown>, allowed: readonly string[], errors: string[]): void {
  for (const k of Object.keys(c)) {
    if (!allowed.includes(k)) errors.push(`条件含未知字段：${k}`);
  }
}

/**
 * 校验观察条件结构；非法 → HttpError(400)（07 A12：非法条件 400）。
 * 通过时返回 canonical 文本（供摘要与库内 canonical 冗余列使用）。
 */
export function validateCondition(condition: unknown): { canonical: string } {
  if (condition === null || typeof condition !== "object" || Array.isArray(condition)) {
    throw new HttpError(400, "无效的观察条件：条件必须是对象（如 {\"kind\":\"price_above\",\"value\":1700}）");
  }
  const c = condition as Record<string, unknown>;
  const kind = c.kind;
  if (typeof kind !== "string" || !(OBSERVATION_CONDITION_KINDS as readonly string[]).includes(kind)) {
    throw new HttpError(
      400,
      `无效的观察条件：未知条件类型 ${String(kind)}（支持：${OBSERVATION_CONDITION_KINDS.join(" / ")}）`,
    );
  }

  const errors: string[] = [];
  switch (kind as ObservationConditionKind) {
    case "price_above":
    case "price_below":
      requireNumber(c, "value", { min: 0 }, errors);
      break;
    case "pct_change_within_days":
      requireNumber(c, "pct", { min: -100, max: 100 }, errors);
      requireNumber(c, "days", { min: 1, max: 250, integer: true }, errors);
      break;
    case "volume_above":
      requireNumber(c, "volume", { min: 0 }, errors);
      break;
    case "note_only":
      // 纯文字观察：无参数要求（条件=人工留意，不接数据面）
      break;
  }
  if (errors.length > 0) {
    throw new HttpError(400, `无效的观察条件：${errors.join("；")}`);
  }

  // 未知键拒绝（非法字段 → 400）
  const allowed: Record<ObservationConditionKind, readonly string[]> = {
    price_above: ["kind", "value"],
    price_below: ["kind", "value"],
    pct_change_within_days: ["kind", "pct", "days"],
    volume_above: ["kind", "volume"],
    note_only: ["kind"],
  };
  const extra: string[] = [];
  for (const k of Object.keys(c)) {
    if (!allowed[kind as ObservationConditionKind].includes(k)) extra.push(k);
  }
  if (extra.length > 0) {
    throw new HttpError(400, `无效的观察条件：条件含未知字段 ${extra.join("、")}`);
  }

  return { canonical: canonicalCondition(condition) };
}

/** 条件摘要：canonical(condition) 的 SHA-256（observation.condition_digest 幂等键） */
export function conditionDigestOf(condition: unknown): string {
  return crypto.createHash("sha256").update(canonicalCondition(condition)).digest("hex");
}