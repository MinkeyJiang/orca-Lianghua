/**
 * 策略管理（v2阶段2批2c）：strategies 表的读取与启停/参数更新。
 * ================================
 * - 只管理内置已知策略（DEFAULT_STRATEGIES：ma_cross / breakout）；未知策略名
 *   不落库（迁移 seed 也不会注入），因此启停/参数更新对未知名返回 404；
 * - params_json 持久化 { fast?, slow?, lookback? }（数值校验，正整数），
 *   由 scan.ts 解析后传给 createSignalEvaluator（解析失败/缺字段用默认值）；
 * - SQLite 单一写入方约定不变：仅本 Node 服务写库，侧车只读。
 */

import { HttpError } from "../shared/codes.js";
import { getDb } from "./db.js";
import { DEFAULT_STRATEGIES } from "./scan.js";
import type { BacktestStrategy } from "./backtest.js";

/** 内置已知策略集合（与 backtest.ts / scan.ts 一致） */
export const KNOWN_STRATEGIES: readonly BacktestStrategy[] = DEFAULT_STRATEGIES;

/** strategies 表一行（params_json 已解析） */
export interface StrategyRow {
  name: BacktestStrategy;
  enabled: boolean;
  /** 数值参数（可空对象）；非法 JSON 存储视为 null（读取时容错为 {}） */
  params: Record<string, number> | null;
  createdAt: string;
  updatedAt: string;
}

interface StrategyDbRow {
  name: string;
  enabled: number;
  params_json: string | null;
  created_at: string;
  updated_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** params_json 容错解析：null/空 → null；坏 JSON / 非对象 → null（不抛，读取路径永不因脏数据崩） */
export function parseParamsJson(raw: string | null): Record<string, number> | null {
  if (raw == null || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
      }
      return out;
    }
    return null;
  } catch {
    return null;
  }
}

function rowToStrategy(r: StrategyDbRow): StrategyRow {
  return {
    name: r.name as BacktestStrategy,
    enabled: Number(r.enabled) === 1,
    params: parseParamsJson(r.params_json),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** 全量策略列表（按内置顺序 ma_cross, breakout 排序） */
export function listStrategies(): StrategyRow[] {
  const rows = getDb()
    .prepare("SELECT name, enabled, params_json, created_at, updated_at FROM strategies")
    .all() as StrategyDbRow[];
  const byName = new Map(rows.map((r) => [r.name, rowToStrategy(r)]));
  return KNOWN_STRATEGIES.flatMap((n) => {
    const row = byName.get(n);
    return row ? [row] : [];
  });
}

/** 策略启停：body { enabled: boolean }；未知名 404 */
export function setStrategyEnabled(name: string, input: { enabled?: unknown }): StrategyRow {
  if (!isKnownStrategy(name)) {
    throw new HttpError(404, `未知策略：${name}`);
  }
  const enabled = input?.enabled;
  if (typeof enabled !== "boolean") {
    throw new HttpError(400, "enabled 必须为 boolean");
  }
  const info = getDb()
    .prepare("UPDATE strategies SET enabled = ?, status = ?, updated_at = ? WHERE name = ?")
    .run(enabled ? 1 : 0, enabled ? "active" : "paused", nowIso(), name);
  if (info.changes === 0) {
    // 表未 seed（极旧库手动建表）等情况：补一行再返回
    const ts = nowIso();
    getDb()
      .prepare(
        "INSERT OR IGNORE INTO strategies (name, enabled, params_json, created_at, updated_at, status) VALUES (?, ?, NULL, ?, ?, ?)",
      )
      .run(name, enabled ? 1 : 0, ts, ts, enabled ? "active" : "paused");
  }
  return getStrategy(name);
}

/** 参数更新：body { fast?, slow?, lookback? }，正整数校验；未知名 404；全空体 400 */
export function updateStrategyParams(
  name: string,
  input: { fast?: unknown; slow?: unknown; lookback?: unknown },
): StrategyRow {
  if (!isKnownStrategy(name)) {
    throw new HttpError(404, `未知策略：${name}`);
  }
  const body = input ?? {};
  const keys = Object.keys(body);
  if (keys.length === 0) {
    throw new HttpError(400, "至少提供一个参数：fast / slow / lookback");
  }
  for (const key of keys) {
    if (key !== "fast" && key !== "slow" && key !== "lookback") {
      throw new HttpError(400, `未知参数：${key}（允许 fast / slow / lookback）`);
    }
  }
  // 数值校验：正整数且合理上界（均线/窗口不宜超过 250 个交易日）
  const MAX = 250;
  const cleaned: Record<string, number> = {};
  for (const key of ["fast", "slow", "lookback"] as const) {
    if (body[key] === undefined) continue;
    const v = Number(body[key]);
    if (!Number.isInteger(v) || v <= 0) {
      throw new HttpError(400, `${key} 必须为正整数，收到：${JSON.stringify(body[key])}`);
    }
    if (v > MAX) {
      throw new HttpError(400, `${key} 不能超过 ${MAX}，收到：${v}`);
    }
    // ma_cross 约定 fast < slow（breakout 的 slow/lookback 无此约束）
    if (key === "slow" && cleaned.fast !== undefined && v <= cleaned.fast) {
      throw new HttpError(400, `slow 必须大于 fast（fast=${cleaned.fast}, slow=${v}）`);
    }
    if (key === "fast" && body.slow !== undefined && Number(body.slow) <= v) {
      throw new HttpError(400, `fast 必须小于 slow（fast=${v}, slow=${Number(body.slow)}）`);
    }
    cleaned[key] = v;
  }
  // 与现有 params 合并（只更新提供的字段）
  const existing = getStrategy(name);
  const merged: Record<string, number> = { ...(existing.params ?? {}), ...cleaned };
  if (merged.fast != null && merged.slow != null && merged.slow <= merged.fast) {
    throw new HttpError(400, `slow 必须大于 fast（fast=${merged.fast}, slow=${merged.slow}）`);
  }
  getDb()
    .prepare("UPDATE strategies SET params_json = ?, updated_at = ? WHERE name = ?")
    .run(JSON.stringify(merged), nowIso(), name);
  return getStrategy(name);
}

/** 单策略查询；未知名 404 */
export function getStrategy(name: string): StrategyRow {
  if (!isKnownStrategy(name)) {
    throw new HttpError(404, `未知策略：${name}`);
  }
  const row = getDb()
    .prepare("SELECT name, enabled, params_json, created_at, updated_at FROM strategies WHERE name = ?")
    .get(name) as StrategyDbRow | undefined;
  if (!row) {
    // 极旧库：表存在但该行缺失（理论上迁移已 seed）——返回默认结构不落库
    const ts = "";
    return { name: name as BacktestStrategy, enabled: true, params: null, createdAt: ts, updatedAt: ts };
  }
  return rowToStrategy(row);
}

function isKnownStrategy(name: string): name is BacktestStrategy {
  return (KNOWN_STRATEGIES as readonly string[]).includes(name);
}
