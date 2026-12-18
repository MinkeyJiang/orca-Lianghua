/**
 * M7 风控规则引擎（v2阶段3批3a）
 * ================================
 * 面向「信号过滤 / 建议降级」的规则评估引擎，与 shared/rules.ts 的持仓体检
 * （阶梯/T+1/整数手等存量纪律）互补：
 *
 * - 规则定义（RISK_RULE_DEFS）：name / 类型（trade_freq | exposure | anomaly）/
 *   参数 schema（min/max 校验边界）/ 默认参数，是 risk_rules 表 seed 与 API 校验的唯一来源；
 * - 纯函数评估（evaluateRiskRules）：输入规则集 + 评估上下文（无 IO、无库访问，可单测），
 *   输出逐规则评估结果（触发/跳过/未启用/数据缺失标注）；
 * - 数据不虚造：依赖数据缺失（如板块归属未知、交易笔数无法统计）时显式标注
 *   skipped + missingData 原因，绝不编造「通过」或「触发」；
 * - 降级兜底：本模块不抛出 —— 单条规则评估异常由 evaluateRiskRules 捕获记入
 *   error 字段并跳过该规则，不崩扫描/体检主链路。
 *
 * 并入链路：
 * - scan.ts 扫描流水线：买入信号过滤/降级标注（触发上限的买入信号降级或标注）；
 * - advice.ts 持仓建议：建议条附风控标注（riskFlags）。
 */

import { getDb } from "./db.js";

// ---------------------------------------------------------------------------
// 规则定义（schema 唯一来源：migrations v5 seed 与 API 校验都引用这里的边界）
// ---------------------------------------------------------------------------

/** 规则类型：交易频率 / 暴露度 / 异动阈值（N4 规则化迁移） */
export type RiskRuleType = "trade_freq" | "exposure" | "anomaly";

/** 单条参数定义（数值参数，min/max 为合法闭区间） */
export interface RiskParamDef {
  key: string;
  /** 展示名（中文） */
  label: string;
  min: number;
  max: number;
  default: number;
  /** 单位说明（人读，如 "%" / "次" / "倍" / "ms"） */
  unit?: string;
}

/** 内置风控规则定义 */
export interface RiskRuleDef {
  name: string;
  type: RiskRuleType;
  /** 展示名（中文） */
  label: string;
  /** 规则说明（人读） */
  description: string;
  params: RiskParamDef[];
}

/** N4 异动窗口默认值（与批2e anomaly.ts ANOMALY_SURGE_WINDOW_MS 一致：5 分钟） */
export const ANOMALY_SURGE_WINDOW_MS_DEFAULT = 5 * 60 * 1000;

/**
 * 内置规则清单与默认值：
 * - max_monthly_trades：月交易次数上限（防过度交易）；执行侧缺当月成交记录时
 *   显式标注缺失（当前库无成交记录表，评估默认走 missingData 分支）；
 * - sector_exposure：板块暴露上限（单一板块占持仓市值比例上限）；板块归属
 *   数据当前无来源（stock_meta 无行业字段），评估显式标注缺失；
 * - single_position：单票仓位上限（占组合比例上限）；持仓 weightPercent 可得，
 *   真实可评估；
 * - anomaly_*：N4 异动阈值（批2e写死常量迁移入表），默认值与批2e完全一致。
 */
export const RISK_RULE_DEFS: readonly RiskRuleDef[] = [
  {
    name: "max_monthly_trades",
    type: "trade_freq",
    label: "月交易次数上限",
    description: "单一自然月内的买入/卖出总笔数上限，超过则抑制新买入信号（防过度交易）",
    params: [{ key: "limit", label: "月交易次数上限", min: 1, max: 500, default: 20, unit: "次" }],
  },
  {
    name: "sector_exposure",
    type: "exposure",
    label: "板块暴露上限",
    description: "单一板块市值占组合比例上限，超过则抑制该板块新买入信号",
    params: [{ key: "maxPct", label: "单一板块占比上限", min: 1, max: 100, default: 40, unit: "%" }],
  },
  {
    name: "single_position",
    type: "exposure",
    label: "单票仓位上限",
    description: "单只股票市值占组合比例上限，超过则抑制新买入信号并对持仓标注",
    params: [{ key: "maxPct", label: "单票占组合上限", min: 1, max: 100, default: 30, unit: "%" }],
  },
  {
    name: "anomaly_surge",
    type: "anomaly",
    label: "异动：拉升阈值",
    description: "5 分钟窗口内涨幅达到阈值判定为拉升（默认 3%，与批2e行为一致）",
    params: [
      { key: "surgePct", label: "拉升涨幅阈值", min: 0.1, max: 20, default: 3.0, unit: "%" },
      { key: "windowMs", label: "拉升窗口时长", min: 10_000, max: 3_600_000, default: ANOMALY_SURGE_WINDOW_MS_DEFAULT, unit: "ms" },
    ],
  },
  {
    name: "anomaly_volume",
    type: "anomaly",
    label: "异动：放量量比",
    description: "相邻快照成交量比达到阈值判定为放量（默认 2 倍，与批2e行为一致）",
    params: [{ key: "volumeRatio", label: "放量量比阈值", min: 1.1, max: 100, default: 2.0, unit: "倍" }],
  },
  {
    name: "anomaly_limit",
    type: "anomaly",
    label: "异动：封板/开板阈值",
    description: "涨幅触及 ±阈值判定封板/开板（默认 ±9.9%，与批2e行为一致）",
    params: [
      { key: "upPct", label: "涨停线", min: 1, max: 20, default: 9.9, unit: "%" },
      { key: "downPct", label: "跌停线", min: -20, max: -1, default: -9.9, unit: "%" },
    ],
  },
] as const;

/** 按名取规则定义；未知规则名返回 null（API 404 用） */
export function getRiskRuleDef(name: string): RiskRuleDef | null {
  return RISK_RULE_DEFS.find((r) => r.name === name) ?? null;
}

/** 默认参数（key → value），来自 RISK_RULE_DEFS */
export function defaultParamsOf(def: RiskRuleDef): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of def.params) out[p.key] = p.default;
  return out;
}

/** migrations v5 seed 的默认行（name + params_json），供测试断言与 seed 对齐 */
export const RISK_RULE_SEED: readonly { name: string; params: Record<string, number> }[] =
  RISK_RULE_DEFS.map((def) => ({ name: def.name, params: defaultParamsOf(def) }));

// ---------------------------------------------------------------------------
// 规则行：读取 / 解析 / 更新（risk_rules 表；SQLite 单一写入方 = Node 侧不变）
// ---------------------------------------------------------------------------

/** risk_rules 一行（params_json 已解析、缺失字段回填默认值） */
export interface RiskRuleRow {
  name: string;
  type: RiskRuleType;
  label: string;
  description: string;
  enabled: boolean;
  /** 参数（表内缺失/非法字段回退默认值，读取路径永不因脏数据崩） */
  params: Record<string, number>;
  createdAt: string;
  updatedAt: string;
}

interface RiskRuleDbRow {
  name: string;
  enabled: number;
  params_json: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * params_json 容错解析：null/空/坏 JSON/非对象 → null；仅保留有限数值字段。
 * （与 strategies.parseParamsJson 同口径。）
 */
export function parseRiskParamsJson(raw: string | null): Record<string, number> | null {
  if (raw == null || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
      }
      return Object.keys(out).length > 0 ? out : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** db 行 → RiskRuleRow（未提供的参数回填默认值） */
export function rowToRiskRule(r: RiskRuleDbRow): RiskRuleRow | null {
  const def = getRiskRuleDef(r.name);
  if (!def) return null; // 表内未知规则名忽略（向前兼容）
  const stored = parseRiskParamsJson(r.params_json) ?? {};
  const params: Record<string, number> = {};
  for (const p of def.params) {
    const v = stored[p.key];
    params[p.key] = typeof v === "number" && Number.isFinite(v) ? v : p.default;
  }
  return {
    name: def.name,
    type: def.type,
    label: def.label,
    description: def.description,
    enabled: Number(r.enabled) === 1,
    params,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * 全量规则列表（按 RISK_RULE_DEFS 内置顺序）。
 * 表不存在/行缺失时回退默认规则（enabled=true + 默认参数），不崩、不虚造时间戳。
 */
/**
 * risk_rules 读取失败语义（N1f 两分支，契约 §9）:
 * - 表不存在（新库未初始化，sqlite no such table）→ 返回 null（调用方按默认规则集兑底，ok:true）;
 * - 表存在但读不到（其它读取异常）→ 抛出让 riskContext 走 fail-closed（ok:false/degraded:true/reason，
 *   绝不返回空规则当「无规则」——首席官定稿：禁止空规则当无规则）。
 */
export function listRiskRules(db = getDb()): RiskRuleRow[] {
  let rows: RiskRuleDbRow[];
  try {
    rows = db
      .prepare("SELECT name, enabled, params_json, created_at, updated_at FROM risk_rules")
      .all() as RiskRuleDbRow[];
  } catch (err) {
    const msg = String((err as Error).message ?? err);
    if (/no such table/i.test(msg)) {
      rows = []; // 新库初始化场景：默认集兑底（契约 §9 两分支之一）
    } else {
      throw err; // 表存在但读不到：fail-closed，让调用方显式降级（非静默）
    }
  }
  const byName = new Map(rows.map((r) => [r.name, r]));
  return RISK_RULE_DEFS.flatMap((def) => {
    const row = byName.get(def.name);
    if (row) {
      const mapped = rowToRiskRule(row);
      return mapped ? [mapped] : [];
    }
    // 行缺失（迁移前 seed 失败等）：默认结构，不落库
    const ts = "";
    return [
      {
        name: def.name,
        type: def.type,
        label: def.label,
        description: def.description,
        enabled: true,
        params: defaultParamsOf(def),
        createdAt: ts,
        updatedAt: ts,
      },
    ];
  });
}

/**
 * 读取生效参数（评估入口用）：name → params；仅取 enabled=1 的规则。
 * 表不存在/解析失败 → 该规则缺席（调用方按缺省处理）。
 */
export function loadEnabledRiskParams(db = getDb()): Map<string, Record<string, number>> {
  const map = new Map<string, Record<string, number>>();
  for (const rule of listRiskRules(db)) {
    if (rule.enabled) map.set(rule.name, rule.params);
  }
  return map;
}

/**
 * 参数更新校验：body 中出现的 key 必须在规则定义内、数值合法（含边界）。
 * 返回清洗后的合并参数（与现有值合并，只更新提供的字段）；非法抛 HttpError(400)。
 */
export function validateRiskParams(
  name: string,
  body: Record<string, unknown>,
  existing: Record<string, number> | null,
): Record<string, number> {
  const def = getRiskRuleDef(name);
  if (!def) {
    const err = new Error(`未知规则：${name}`) as Error & { status?: number };
    err.status = 404;
    throw err;
  }
  const keys = Object.keys(body);
  if (keys.length === 0) {
    const err = new Error(`至少提供一个参数：${def.params.map((p) => p.key).join(" / ")}`) as Error & {
      status?: number;
    };
    err.status = 400;
    throw err;
  }
  const allowed = new Set(def.params.map((p) => p.key));
  for (const key of keys) {
    if (!allowed.has(key)) {
      const err = new Error(`未知参数：${key}（允许 ${[...allowed].join(" / ")}）`) as Error & {
        status?: number;
      };
      err.status = 400;
      throw err;
    }
  }
  const merged: Record<string, number> = { ...(existing ?? defaultParamsOf(def)) };
  for (const p of def.params) {
    if (body[p.key] === undefined) continue;
    const v = Number(body[p.key]);
    if (!Number.isFinite(v)) {
      const err = new Error(`${p.key} 必须为数值，收到：${JSON.stringify(body[p.key])}`) as Error & {
        status?: number;
      };
      err.status = 400;
      throw err;
    }
    if (v < p.min || v > p.max) {
      const err = new Error(
        `${p.key}（${p.label}）须在 ${p.min} ~ ${p.max}${p.unit ?? ""} 之间，收到：${v}`,
      ) as Error & { status?: number };
      err.status = 400;
      throw err;
    }
    merged[p.key] = v;
  }
  return merged;
}

/** 更新单条规则（params 与/或 enabled）；返回更新后的行。未知规则 404。 */
export function updateRiskRule(
  name: string,
  input: { params?: Record<string, unknown>; enabled?: unknown },
  db = getDb(),
): RiskRuleRow {
  const def = getRiskRuleDef(name);
  if (!def) {
    const err = new Error(`未知规则：${name}`) as Error & { status?: number };
    err.status = 404;
    throw err;
  }
  const current = listRiskRules(db).find((r) => r.name === name)!;
  const body = input ?? {};
  const hasParams = body.params != null && typeof body.params === "object" && !Array.isArray(body.params);
  const hasEnabled = body.enabled !== undefined;
  if (!hasParams && !hasEnabled) {
    const err = new Error("至少提供 params 或 enabled 之一") as Error & { status?: number };
    err.status = 400;
    throw err;
  }
  let enabledVal = current.enabled ? 1 : 0;
  if (hasEnabled) {
    if (typeof body.enabled !== "boolean") {
      const err = new Error("enabled 必须为 boolean") as Error & { status?: number };
      err.status = 400;
      throw err;
    }
    enabledVal = body.enabled ? 1 : 0;
  }
  let paramsJson = current.params;
  if (hasParams) {
    // 校验非法参数（400）；允许空对象（= 仅改 enabled 的调用方习惯，参数不变）
    const paramBody = body.params as Record<string, unknown>;
    if (Object.keys(paramBody).length > 0) {
      paramsJson = validateRiskParams(name, paramBody, current.params);
    }
  }
  const now = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO risk_rules (name, enabled, params_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET enabled = excluded.enabled, params_json = excluded.params_json, updated_at = excluded.updated_at`,
    )
    .run(name, enabledVal, JSON.stringify(paramsJson), current.createdAt || now, now);
  void info;
  return listRiskRules(db).find((r) => r.name === name)!;
}

// ---------------------------------------------------------------------------
// 纯函数评估引擎（无 IO，可单测）
// ---------------------------------------------------------------------------

/** 规则评估结果 */
export interface RiskRuleResult {
  rule: string;
  type: RiskRuleType;
  /** 触发（超限）/ passed（未超）/ skipped（未启用或数据缺失）/ error（评估异常） */
  status: "triggered" | "passed" | "skipped" | "error";
  /** 触发时的限值（原样回显） */
  limit: number | null;
  /** 实际观测值（可得时）；数据缺失时为 null */
  observed: number | null;
  /** 人读说明（触发/跳过原因） */
  message: string;
  /** skipped 且因依赖数据缺失时给出原因（数据不虚造：显式标注） */
  missingData?: string;
}

/** 扁平化持仓切片（评估引擎只读这些字段，避免耦合 portfolio 结构） */
export interface RiskPositionSlice {
  code: string;
  /** 规范化板块 key（行业/主题归属）；null = 归属未知（数据缺失，不虚构） */
  sector: string | null;
  /** 占组合比例（百分数，43 表示 43%）；null = 市值/权重不可得 */
  weightPercent: number | null;
}

/** 规则评估上下文（调用方聚合好传入；纯函数不访问库/网络） */
export interface RiskEvalContext {
  /** 当前持仓切片 */
  positions: RiskPositionSlice[];
  /**
   * 当月已发生交易笔数（买卖合计）。
   * null = 依赖数据缺失（当前库无成交记录，评估显式标注）。
   */
  monthlyTrades: number | null;
}

/** 单规则评估输入 */
export interface RiskRuleEvalInput {
  name: string;
  type: RiskRuleType;
  enabled: boolean;
  params: Record<string, number>;
}

function skipped(rule: RiskRuleEvalInput, message: string, missingData?: string): RiskRuleResult {
  return { rule: rule.name, type: rule.type, status: "skipped", limit: null, observed: null, message, missingData };
}

function triggered(
  rule: RiskRuleEvalInput,
  limit: number,
  observed: number,
  message: string,
): RiskRuleResult {
  return { rule: rule.name, type: rule.type, status: "triggered", limit, observed, message };
}

/**
 * 评估单条规则（纯函数）：
 * - 未启用 → skipped；
 * - 单票仓位上限：取持仓中 weightPercent 最大值与上限比较（恰好等于阈值不触发，
 *   语义为「上限」= 不超过）；weightPercent 全缺失 → skipped + missingData；
 * - 板块暴露上限：按 sector 聚合 weightPercent 求和，取最大板块与上限比较；
 *   sector 全缺失 → skipped + missingData（不把未知归属捏造成「其他板块」）；
 * - 月交易次数上限：monthlyTrades == null → skipped + missingData（不编造 0）；
 *   否则与 limit 比较（恰好等于阈值即触发——次数上限语义是「已达上限不再买」）；
 * - anomaly_* 规则在纯持仓评估中不适用（阈值供 anomaly.ts 读取），skipped。
 *
 * 任何意外异常 → status=error（降级兜底：不崩调用方主链路）。
 */
export function evaluateRiskRule(rule: RiskRuleEvalInput, ctx: RiskEvalContext): RiskRuleResult {
  try {
    if (!rule.enabled) return skipped(rule, "规则未启用");

    if (rule.type === "anomaly") {
      // 异动阈值规则由 anomaly.ts 消费（不做持仓评估），此处仅透传配置语义
      return skipped(rule, "异动阈值规则（供异动监测消费，无持仓评估语义）");
    }

    if (rule.name === "single_position") {
      const limit = rule.params.maxPct ?? 0;
      const withWeight = ctx.positions.filter((p) => p.weightPercent != null);
      if (withWeight.length === 0) {
        return skipped(rule, "持仓权重数据缺失（行情缺市值或无持仓）", "weightPercent 不可得");
      }
      const top = withWeight.reduce((a, b) => ((b.weightPercent as number) > (a.weightPercent as number) ? b : a));
      const observed = top.weightPercent as number;
      if (observed > limit) {
        return triggered(
          rule,
          limit,
          observed,
          `${top.code} 仓位 ${observed.toFixed(1)}% 超过单票上限 ${limit}%`,
        );
      }
      return { rule: rule.name, type: rule.type, status: "passed", limit, observed, message: `单票最大仓位 ${observed.toFixed(1)}% ≤ ${limit}%` };
    }

    if (rule.name === "sector_exposure") {
      const limit = rule.params.maxPct ?? 0;
      const withSector = ctx.positions.filter((p) => p.sector != null && p.weightPercent != null);
      if (withSector.length === 0) {
        return skipped(rule, "板块归属数据缺失（stock_meta 无行业字段，依赖数据未接入）", "sector 归属不可得");
      }
      const bySector = new Map<string, number>();
      for (const p of withSector) {
        const s = p.sector as string;
        const next = (bySector.get(s) ?? 0) + (p.weightPercent as number);
        bySector.set(s, next);
      }
      // 最大板块（并列取名称序稳定）
      let topSector = "";
      let topVal = -1;
      for (const [s, v] of [...bySector.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (v > topVal) {
          topVal = v;
          topSector = s;
        }
      }
      const observed = Math.round(topVal * 100) / 100;
      if (observed > limit) {
        return triggered(rule, limit, observed, `板块「${topSector}」合计 ${observed.toFixed(1)}% 超过板块上限 ${limit}%`);
      }
      return { rule: rule.name, type: rule.type, status: "passed", limit, observed, message: `最大板块「${topSector}」合计 ${observed.toFixed(1)}% ≤ ${limit}%` };
    }

    if (rule.name === "max_monthly_trades") {
      const limit = rule.params.limit ?? 0;
      if (ctx.monthlyTrades == null) {
        return skipped(rule, "当月成交笔数数据缺失（暂无成交记录来源）", "monthlyTrades 不可得");
      }
      const observed = ctx.monthlyTrades;
      if (observed >= limit) {
        return triggered(rule, limit, observed, `当月交易 ${observed} 笔已达上限 ${limit} 笔，抑制新买入`);
      }
      return { rule: rule.name, type: rule.type, status: "passed", limit, observed, message: `当月交易 ${observed} 笔 < 上限 ${limit} 笔` };
    }

    // 未知规则名（定义漂移防御）：skipped 不抛
    return skipped(rule, "未知规则（无评估实现）");
  } catch (err) {
    return {
      rule: rule.name,
      type: rule.type,
      status: "error",
      limit: null,
      observed: null,
      message: `规则评估异常：${(err as Error).message ?? err}`,
    };
  }
}

/**
 * 评估规则集：逐条评估，永不抛出（单条 error 不影响其余规则）。
 * 这是扫描流水线 / 持仓体检链路的统一入口。
 */
export function evaluateRiskRules(rules: RiskRuleEvalInput[], ctx: RiskEvalContext): RiskRuleResult[] {
  const out: RiskRuleResult[] = [];
  for (const rule of rules) {
    out.push(evaluateRiskRule(rule, ctx));
  }
  return out;
}

/** 从生效参数构造评估输入（loadEnabledRiskParams → RiskRuleEvalInput[]） */
export function rulesFromParams(params: Map<string, Record<string, number>>): RiskRuleEvalInput[] {
  return RISK_RULE_DEFS.flatMap((def) => {
    const p = params.get(def.name);
    if (!p) return []; // 未启用（表内 enabled=0 或行缺席）
    return [{ name: def.name, type: def.type, enabled: true, params: p }];
  });
}

/**
 * 汇总评估结果中「触发」的规则名（信号过滤/建议降级用）：
 * 触发了 max_monthly_trades / sector_exposure / single_position 之一的买入信号应降级或标注。
 */
export function triggeredRuleNames(results: RiskRuleResult[]): string[] {
  return results.filter((r) => r.status === "triggered").map((r) => r.rule);
}
