/**
 * 策略注册中心（Q2，feat/quant-q2-registry）
 * ================================
 * v8 strategies 表的注册/启停/参数管理，为量化团队策略接入的唯一定义点：
 * - register(spec)：name 唯一（重名拒绝）；requiredData 逐项匹配契约 v1 白名单
 *   （klines/factors/meta/tradeDates/limitPool/riskContext，不认识的域拒绝）；
 *   paramsSchema 结构校验（type ∈ int|number|boolean，default 类型匹配，min<max）；
 * - enable(name, params)：params 按 params_schema 白名单校验（多参拒绝 / 缺参用默认 /
 *   类型不符拒绝 / min-max 越界拒绝）→ 写 params_json + params_version 递增 →
 *   status=active。激活前二次校验：requiredData 各数据域当前可得（data.* 探测，
 *   degraded/不可得 → 拒绝激活，绝不静默）；
 * - pause(name)：status=paused —— **只停新入场信号（买入），存量持仓的离场义务
 *   （止损/止盈/策略 exit 信号）不受影响**：paused 策略仍参与扫描但只产出 exit/sell
 *   信号（落 scan_results 正常留痕、signal_json 附 pausedExit:true 标注，buy 丢弃）
 *   ——P0-2 修复定稿；retire(name)：status=retired，不参与调度，历史数据保留；
 * - list()：全量（含 required_data / params_schema / status / params_version）；
 * - params 只含信号参数：风控参数（仓位/频率/maxMonthlyTrades 等）不进 params，
 *   归 risk_rules 表（风控表 R2.4：max_monthly_trades 买卖总笔数口径；若注册
 *   backtestDefaults MAX_MONTHLY_TRADES=8 同类口径须按买入回合计并与 R2.4 取严——
 *   本模块不落风控参数，仅此备注防两口径混淆）；
 * - 权限（Q2）：register/enable/pause/retire 为 A 形态内部调用（策略模块不得调用，
 *   契约 §8 只开放 data.*）；HTTP 只开放只读 list（Q6 挂 token 写路由）；
 * - SQLite 单一写入方语义不变：仅本 Node 服务写库。
 */

import { HttpError } from "../../shared/codes.js";
import { getDb } from "../db.js";
import { data } from "./data.js";
import type { KlineAdjust } from "../klines.js";

/** 契约 v1 数据域白名单（与 data.* 面板键一一对应） */
export const CONTRACT_DATA_DOMAINS = [
  "klines",
  "factors",
  "meta",
  "tradeDates",
  "limitPool",
  "riskContext",
] as const;

export type ContractDataDomain = (typeof CONTRACT_DATA_DOMAINS)[number];

/** 参数 schema 单项（JSON 存储）：type + default + 可选 min/max */
export interface ParamSpec {
  type: "int" | "number" | "boolean";
  default?: number | boolean;
  min?: number;
  max?: number;
}

/** 注册规格（register 入参） */
export interface StrategySpec {
  name: string;
  displayName?: string;
  /** 策略定义版本（默认 v1；算法变更时升版） */
  version?: string;
  /** quant_team=量化团队策略；platform=平台内置 */
  owner?: "quant_team" | "platform";
  /** requiredData：逐项 "数据域[:参数][:量]"，如 "klines:qfq:1600" / "factors" */
  requiredData: string[];
  /** paramsSchema：参数名 → {type, default?, min?, max?} */
  paramsSchema: Record<string, ParamSpec>;
}

/** strategies v8 一行（注册视角，list() 出参） */
export interface RegisteredStrategy {
  name: string;
  version: string;
  displayName: string | null;
  owner: "quant_team" | "platform";
  requiredData: string[];
  paramsSchema: Record<string, ParamSpec>;
  status: "active" | "paused" | "retired";
  /** enabled 布尔（一个版本兼容保留；读侧以 status 为准） */
  enabled: boolean;
  params: Record<string, number> | null;
  paramsVersion: number;
  createdAt: string;
  updatedAt: string;
}

/** requiredData 单项解析结果 */
interface ParsedRequiredData {
  domain: ContractDataDomain;
  /** 数据域参数段（如 qfq）；无参数域为 null */
  arg: string | null;
  /** 请求量（如 K 线根数）；无数值为 null */
  amount: number | null;
  /** 原样字符串（错误信息回显用） */
  raw: string;
}

interface StrategyV8DbRow {
  name: string;
  enabled: number;
  params_json: string | null;
  created_at: string;
  updated_at: string;
  version: string;
  display_name: string | null;
  owner: string;
  required_data: string | null;
  params_schema: string | null;
  status: string;
  params_version: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * requiredData 逐项解析 + 契约白名单校验：
 * - 合法形态：`domain` | `domain:arg` | `domain:arg:amount`（klines 用 "klines:qfq:1600"）；
 * - 域名必须在 CONTRACT_DATA_DOMAINS（不认识 → HttpError 400）；
 * - amount 必须为正整数。
 */
export function parseRequiredData(items: unknown): ParsedRequiredData[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw new HttpError(400, "requiredData 必须为非空数组（契约 v1 数据域逐项声明）");
  }
  return items.map((raw, i) => {
    if (typeof raw !== "string" || raw.trim() === "") {
      throw new HttpError(400, `requiredData[${i}] 必须为非空字符串，收到：${JSON.stringify(raw)}`);
    }
    const s = raw.trim();
    const parts = s.split(":");
    const domain = parts[0] as ContractDataDomain;
    if (!(CONTRACT_DATA_DOMAINS as readonly string[]).includes(domain)) {
      throw new HttpError(
        400,
        `requiredData[${i}] 数据域「${domain}」不在契约 v1 白名单（允许：${CONTRACT_DATA_DOMAINS.join("/")}）`,
      );
    }
    const arg = parts.length > 1 && parts[1] !== "" ? (parts[1] ?? null) : null;
    let amount: number | null = null;
    if (parts.length > 2 && parts[2] !== "") {
      const n = Number(parts[2]);
      if (!Number.isInteger(n) || n <= 0) {
        throw new HttpError(400, `requiredData[${i}] 量必须为正整数，收到：${parts[2]}`);
      }
      amount = n;
    }
    return { domain, arg, amount, raw: s };
  });
}

/** paramsSchema 合法性校验（register 时）：结构/类型/默认值/范围 */
function validateParamsSchema(schema: Record<string, ParamSpec>): void {
  for (const [key, spec] of Object.entries(schema)) {
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      throw new HttpError(400, `paramsSchema.${key} 必须为对象（{type, default?, min?, max?}）`);
    }
    if (!["int", "number", "boolean"].includes(spec.type)) {
      throw new HttpError(400, `paramsSchema.${key}.type 必须为 int|number|boolean，收到：${String(spec.type)}`);
    }
    if (spec.default !== undefined) {
      if (spec.type === "boolean") {
        if (typeof spec.default !== "boolean") {
          throw new HttpError(400, `paramsSchema.${key}.default 与 type=boolean 不符`);
        }
      } else if (typeof spec.default !== "number" || !Number.isFinite(spec.default)) {
        throw new HttpError(400, `paramsSchema.${key}.default 必须为有限数值`);
      } else if (spec.type === "int" && !Number.isInteger(spec.default)) {
        throw new HttpError(400, `paramsSchema.${key}.default 必须为整数（type=int）`);
      }
    }
    if (spec.min != null && spec.max != null && spec.min > spec.max) {
      throw new HttpError(400, `paramsSchema.${key}: min(${spec.min}) > max(${spec.max})`);
    }
  }
}

/** 行映射（params_schema/required_data 容错解析：坏 JSON → 空对象/空数组，不抛） */
function rowToRegistered(r: StrategyV8DbRow): RegisteredStrategy {
  let schema: Record<string, ParamSpec> = {};
  if (r.params_schema) {
    try {
      const parsed: unknown = JSON.parse(r.params_schema);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        schema = parsed as Record<string, ParamSpec>;
      }
    } catch {
      schema = {};
    }
  }
  let required: string[] = [];
  if (r.required_data) {
    try {
      const parsed: unknown = JSON.parse(r.required_data);
      if (Array.isArray(parsed)) required = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      required = [];
    }
  }
  let params: Record<string, number> | null = null;
  if (r.params_json) {
    try {
      const parsed: unknown = JSON.parse(r.params_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const out: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
        }
        params = Object.keys(out).length > 0 ? out : null;
      }
    } catch {
      params = null;
    }
  }
  const status = r.status === "retired" || r.status === "paused" ? r.status : "active";
  return {
    name: r.name,
    version: r.version ?? "v1",
    displayName: r.display_name ?? null,
    owner: r.owner === "quant_team" ? "quant_team" : "platform",
    requiredData: required,
    paramsSchema: schema,
    status,
    enabled: Number(r.enabled) === 1,
    params,
    paramsVersion: Number(r.params_version) || 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * 注册新策略：name 唯一（重名 → 409 语义 HttpError 409）；requiredData 白名单逐项校验；
 * paramsSchema 校验；落库（status=paused 起步，激活必须显式 enable——required_data 可得性
 * 激活时二次校验）。
 */
export function register(spec: StrategySpec): RegisteredStrategy {
  const name = String(spec?.name ?? "").trim();
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(name)) {
    throw new HttpError(400, `策略名非法：${JSON.stringify(spec?.name)}（应为小写字母开头的 [a-z0-9_]，2~64 位）`);
  }
  const required = parseRequiredData(spec.requiredData);
  const schema = spec.paramsSchema ?? {};
  validateParamsSchema(schema);
  const db = getDb();
  const existing = db.prepare("SELECT name FROM strategies WHERE name = ?").get(name);
  if (existing) {
    throw new HttpError(409, `策略已注册，name 必须唯一：${name}`);
  }
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO strategies (name, enabled, params_json, created_at, updated_at,
       version, display_name, owner, required_data, params_schema, status, params_version)
     VALUES (?, 0, NULL, ?, ?, ?, ?, ?, ?, ?, 'paused', 1)`,
  ).run(
    name,
    now,
    now,
    spec.version ?? "v1",
    spec.displayName ?? name,
    spec.owner ?? "quant_team",
    JSON.stringify(required.map((r) => r.raw)),
    JSON.stringify(schema),
  );
  return get(name);
}

/** 单策略查询（未注册 → 404） */
export function get(name: string): RegisteredStrategy {
  const row = getDb()
    .prepare("SELECT * FROM strategies WHERE name = ?")
    .get(name) as StrategyV8DbRow | undefined;
  if (!row) throw new HttpError(404, `未注册策略：${name}`);
  return rowToRegistered(row);
}

/** 全量清单（含 required_data/params_schema/status/params_version；按 name 排序稳定输出） */
export function list(): RegisteredStrategy[] {
  const rows = getDb()
    .prepare(
      "SELECT name, enabled, params_json, created_at, updated_at, version, display_name, owner, required_data, params_schema, status, params_version FROM strategies ORDER BY name",
    )
    .all() as StrategyV8DbRow[];
  return rows.map(rowToRegistered);
}

/** status=active 清单（扫描调度用） */
export function listActive(): RegisteredStrategy[] {
  return list().filter((s) => s.status === "active");
}

// ---------------------------------------------------------------------------
// required_data 激活前可得性探测（data.* 只读探测，绝不写库）
// ---------------------------------------------------------------------------

/** 数据域探测结果：available=true 表示该域当前可得（非 degraded） */
export interface DataDomainProbe {
  domain: string;
  available: boolean;
  reason: string;
}
/**
 * 逐数据域探测当前可得性（激活前二次校验）：
 * - klines:arg:amount：探测 arg（代码，默认 SH600519）最近 amount（默认 20）根，
 *   ok:true 且非 degraded 视为可得（qfq 参数作为 adjust 传入现算口径）；
 * - factors：探测 SH600519 最近窗口，ok:true 可得；
 * - meta：探测目标代码行（未知码 notFound → 不可得，显式拒绝）；
 * - tradeDates / limitPool / riskContext：各自出参 ok:true 可得（limitPool 用最近一个
 *   可能的交易日 YYYYMMDD——探测语义是「当前可得性」，拿不到历史 date 属于数据面状态）。
 * 所有探测都是只读 data.* 调用；单个域探测异常按不可得处理（不抛）。
 */
export async function probeDataDomains(requiredData: string[]): Promise<DataDomainProbe[]> {
  const parsed = parseRequiredData(requiredData);
  const probes: DataDomainProbe[] = [];
  for (const item of parsed) {
    try {
      if (item.domain === "klines") {
        // 形态约定 "klines:adjust:count"（如 klines:qfq:1600）：参数段是复权口径而非代码；
        // 探测代码固定 SH600519（探测语义=「数据面是否可得」，非个股检查），
        // 不触发网络同步（fetchKlines 空替身），纯本地存量可得性。
        const adjust = (["qfq", "hf", "none"].includes(item.arg ?? "") ? item.arg : undefined) as KlineAdjust | undefined;
        const count = item.amount ?? 20;
        const r = await data.klines("SH600519", {
          count,
          adjust: adjust ?? undefined,
          fetchKlines: async () => [], // 探测不触发网络同步：纯本地存量可得性检查
        });
        probes.push({
          domain: item.raw,
          available: r.ok && !r.degraded && r.rows.length > 0,
          reason: r.ok ? (r.degraded ? (r.reason ?? "degraded") : "") : (r.reason ?? "不可得"),
        });
      } else if (item.domain === "factors") {
        const r = await data.factors("SH600519", {});
        probes.push({ domain: item.raw, available: r.ok, reason: r.ok ? "" : r.reason });
      } else if (item.domain === "meta") {
        const r = await data.meta("SH600519");
        probes.push({ domain: item.raw, available: r.ok, reason: r.ok ? "" : (r as { reason: string }).reason });
      } else if (item.domain === "tradeDates") {
        const r = await data.tradeDates({});
        probes.push({ domain: item.raw, available: r.ok, reason: r.ok ? "" : r.reason });
      } else if (item.domain === "limitPool") {
        // 探测「接口面」可得性：用一个确定非法日期会 400 抛错，无法当探测；
        // 改用真实语义探测：取今天 YYYYMMDD（拿不到当日池 = 数据面不可得，如实拒绝）
        const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
        const r = await data.limitPool(d);
        probes.push({ domain: item.raw, available: r.ok, reason: r.ok ? "" : r.reason });
      } else {
        // riskContext
        const r = await data.riskContext();
        probes.push({ domain: item.raw, available: r.ok, reason: r.ok ? "" : r.reason });
      }
    } catch (err) {
      probes.push({ domain: item.raw, available: false, reason: `探测异常：${(err as Error).message ?? err}` });
    }
  }
  return probes;
}

/**
 * enable(name, params)：按 params_schema 白名单校验 → 写 params_json + params_version
 * 递增 → status=active。激活前二次校验 requiredData 可得性（degraded/不可得 → 拒绝激活，
 * 显式 HttpError 422 + 逐域原因，绝不静默）。
 * - 多参拒绝：params 键不在 params_schema → 400；
 * - 缺参默认：schema 有 default 的缺失键 → 用 default 补齐后落库；
 * - 类型不符/越界 → 400；
 * - paused/retired → active 均走本入口（retired 复活语义=重新激活，同样二次校验）。
 */
/**
 * updateParams(name, paramsPatch)：参数更新（R2 P0 定稿）——只改 params 并递增 params_version，
 * **不改变 active/paused 生命周期**（与 enable 激活语义严格分开：不做 required_data 二次校验/探测）。
 * - 未知名 404；retired → 409（定义已冻结，新参数/新定义用新 name）；
 * - active/paused：params_schema 白名单校验（未知键 400）→ 更新 params_json、
 *   params_version = 旧值+1、updated_at；status 不变；
 * - 返回更新后的 RegisteredStrategy。
 */
export function updateParams(name: string, paramsPatch: Record<string, unknown> = {}): RegisteredStrategy {
  const current = get(name); // 404 if unknown
  if (current.status === "retired") {
    throw new HttpError(409, `retired 策略定义已冻结：${name}（新参数/新定义请用新 name 重新注册）`);
  }
  // ---- params_schema 白名单校验（与 enable 同口径）----
  const schema = current.paramsSchema;
  const cleaned: Record<string, number> = {};
  for (const key of Object.keys(paramsPatch)) {
    if (!(key in schema)) {
      throw new HttpError(400, `未知参数：${key}（不在 ${name} 的 params_schema 白名单内）`);
    }
    const spec = schema[key]!;
    const v = paramsPatch[key];
    if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v)) {
      throw new HttpError(400, `参数 ${key} 类型不符：应为 ${spec.type}（整数），收到 ${JSON.stringify(v)}`);
    }
    if (spec.type === "int" && !Number.isInteger(v)) {
      throw new HttpError(400, `参数 ${key} 类型不符：应为整数，收到 ${v}`);
    }
    if (spec.min != null && v < spec.min) {
      throw new HttpError(400, `参数 ${key}=${v} 低于下限 ${spec.min}`);
    }
    if (spec.max != null && v > spec.max) {
      throw new HttpError(400, `参数 ${key}=${v} 超出上限 ${spec.max}`);
    }
    cleaned[key] = v;
  }
  // fast<slow 约束（schema 无跨参校验，路由层前置后此处合并校验兜底）
  const merged: Record<string, number> = { ...current.params ?? {}, ...cleaned };
  if (merged.fast != null && merged.slow != null && merged.slow <= merged.fast) {
    throw new HttpError(400, `slow 必须大于 fast（fast=${merged.fast}, slow=${merged.slow}）`);
  }
  const db = getDb();
  const now = new Date().toISOString();
  // 只改 params + params_version + updated_at；status/enabled 均不动（生命周期语义，R2 P0）
  db.prepare(
    `UPDATE strategies SET params_json = ?, params_version = ?, updated_at = ? WHERE name = ?`,
  ).run(JSON.stringify(merged), current.paramsVersion + 1, now, name);
  return get(name);
}

export async function enable(
  name: string,
  params: Record<string, unknown> = {},
  // skipProbe：仅测试替身隔离用（离线参数校验用例）；生产调用方一律不传（激活必二次校验）——
  // R2 P0 后参数更新不再借道 enable，生产无 skipProbe:true 路径。
  options: { skipProbe?: boolean } = {},
): Promise<RegisteredStrategy> {
  const current = get(name); // 404 if unknown
  if (current.status === "retired") {
    // P2（PM 定稿）：retire 不可复活——新参数/新定义用新 name 重新注册
    throw new HttpError(409, `retired 策略不可复活：${name}（请用新 name 重新注册；历史数据已保留）`);
  }
  // ---- params 白名单校验 ----
  const schema = current.paramsSchema;
  const input = params ?? {};
  const cleaned: Record<string, number> = {};
  for (const key of Object.keys(input)) {
    if (!(key in schema)) {
      throw new HttpError(400, `未知参数：${key}（不在 ${name} 的 params_schema 白名单内）`);
    }
    const spec = schema[key]!;
    if (spec.type === "boolean") {
      // boolean 参数语义上不进数值 params_json（策略参数均为数值口径）；类型不符拒绝
      throw new HttpError(400, `参数 ${key} 类型不符：期望 boolean，但本批 params 只收数值信号参数`);
    }
    const v = input[key];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new HttpError(400, `参数 ${key} 类型不符：应为 ${spec.type}，收到 ${JSON.stringify(v)}`);
    }
    if (spec.type === "int" && !Number.isInteger(v)) {
      throw new HttpError(400, `参数 ${key} 类型不符：应为整数（type=int），收到 ${v}`);
    }
    if (spec.min != null && v < spec.min) {
      throw new HttpError(400, `参数 ${key}=${v} 低于下限 ${spec.min}`);
    }
    if (spec.max != null && v > spec.max) {
      throw new HttpError(400, `参数 ${key}=${v} 超出上限 ${spec.max}`);
    }
    cleaned[key] = v;
  }
  // 缺参默认：schema 中有 default 且未提供的键补默认值
  const merged: Record<string, number> = { ...current.params ?? {} };
  for (const [key, spec] of Object.entries(schema)) {
    if (spec.default !== undefined && merged[key] == null && input[key] === undefined) {
      if (typeof spec.default === "number") merged[key] = spec.default;
    }
  }
  Object.assign(merged, cleaned);

  // ---- 激活前二次校验：required_data 逐域可得（非静默） ----
  if (!options.skipProbe) {
    const probes = await probeDataDomains(current.requiredData);
    const unavailable = probes.filter((p) => !p.available);
    if (unavailable.length > 0) {
      const detail = unavailable.map((p) => `${p.domain}：${p.reason || "不可得"}`).join("；");
      throw new HttpError(422, `激活被拒：required_data 数据域不可得（degraded/缺数据，非静默）——${detail}`);
    }
  }

  const db = getDb();
  const now = new Date().toISOString();
  const paramsChanged = JSON.stringify(merged) !== JSON.stringify(current.params ?? {});
  const nextVersion = paramsChanged || current.params == null ? current.paramsVersion + 1 : current.paramsVersion;
  db.prepare(
    `UPDATE strategies
     SET params_json = ?, params_version = ?, status = 'active', enabled = 1, updated_at = ?
     WHERE name = ?`,
  ).run(JSON.stringify(merged), nextVersion, now, name);
  return get(name);
}

/**
 * pause(name)：status=paused + enabled=0。
 * 语义（定稿）：**只停新入场信号（买入）**——扫描调度跳过该策略的新 buy；
 * 存量持仓的离场信号（止损/止盈/策略 exit）不受影响（扫描侧离场信号照常产出，
 * 由测试锁定此语义）。
 */
export function pause(name: string): RegisteredStrategy {
  const current = get(name); // 404 if unknown
  if (current.status === "retired") {
    throw new HttpError(409, `策略已 retired：${name}（不参与调度，无需 pause）`);
  }
  const now = new Date().toISOString();
  getDb()
    .prepare("UPDATE strategies SET status = 'paused', enabled = 0, updated_at = ? WHERE name = ?")
    .run(now, name);
  return get(name);
}

/**
 * retire(name)：不再调度（status=retired + enabled=0），历史数据保留。
 * P2（PM 定稿）：**retire 不可复活**——enable 对 retired 策略返回 409+reason
 * 「retired 策略不可复活，请用新 name 重新注册」；新参数/新定义一律用新 name 注册
 * （同名 register 也拒绝），历史数据与回测可追溯性优先。
 */
export function retire(name: string): RegisteredStrategy {
  get(name); // 404 if unknown
  const now = new Date().toISOString();
  getDb()
    .prepare("UPDATE strategies SET status = 'retired', enabled = 0, updated_at = ? WHERE name = ?")
    .run(now, name);
  return get(name);
}
