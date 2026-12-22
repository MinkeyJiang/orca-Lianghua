/**
 * N1 持仓建议（v2阶段2批2d）
 * ================================
 * 四档建议判定（档位取最高严重度：卖出 > 减持 > 强买 > 持有）：
 * - 卖出：触发清仓线（-8% 止损清仓 / +15% 止盈清仓，口径与 signals.ts 风控体检一致）
 *   或当日 scan_results 该股有 exit 信号；
 * - 减持：触发部分止盈/止损（-3% 减30% / -5% 减50% / +8% 减半）；
 * - 强买：当日 scan_results 该股有 buy 信号且当前不在持仓；
 * - 持有：持仓中、无上述信号、风控体检通过。
 *
 * 每条建议附固定风险提示模板（一句市场风险 + 一句策略风险，文案写死为常量）。
 * 空数据（无持仓且当日无扫描信号）返回空 items，绝不虚造。
 */

import { evaluatePosition, type PositionRiskContext } from "../shared/rules.js";
import { getDb } from "./db.js";
import { buildPositionsView } from "./portfolio.js";
import { beijingToday } from "./signals.js";
import { getScanResults } from "./scan.js";
import { decideEntry, lookupValidationFor } from "./decisionGate.js";
import { loadEnabledRiskParams, rulesFromParams, evaluateRiskRules, triggeredRuleNames } from "./risk.js";
import type { RiskEvalContext, RiskRuleEvalInput } from "./risk.js";

/** 建议四档 */
export type AdviceLevel = "强买" | "持有" | "减持" | "卖出";

/** 档位严重度排序：数值越大越严重（同股多信号按此取最高） */
export const ADVICE_SEVERITY: Record<AdviceLevel, number> = {
  持有: 0,
  强买: 1,
  减持: 2,
  卖出: 3,
};

/** 固定风险提示模板（一句市场风险 + 一句策略风险；文案写死，不随个股变化） */
export const RISK_NOTE_MARKET =
  "市场风险：股价受宏观、政策、流动性与情绪影响波动剧烈，历史表现不代表未来。";
export const RISK_NOTE_STRATEGY =
  "策略风险：量化信号基于历史规律统计，存在失效可能，信号非买卖依据，请结合自身风险承受能力独立决策。";
export const RISK_NOTE = `⚠ ${RISK_NOTE_MARKET}${RISK_NOTE_STRATEGY}`;

/** 单条建议 */
export interface AdviceItem {
  code: string;
  name: string;
  advice: AdviceLevel;
  reasons: string[];
  riskNote: string;
  /** 批3a：风控规则标注（触发/跳过 + 数据缺失显式标注）；无风控上下文时省略 */
  riskFlags?: {
    rule: string;
    status: "triggered" | "passed" | "skipped" | "error";
    message: string;
    missingData?: string;
  }[];
}

/** GET /api/advice 响应 */
export interface AdviceResponse {
  date: string;
  items: AdviceItem[];
  summary: { 强买: number; 持有: number; 减持: number; 卖出: number };
}

/** 止损/止盈清仓线与阶梯（与 signals.ts / rules.ts 风控体检同一口径） */
const CLEAR_LOSS_PCT = -8;
const CLEAR_TAKE_PCT = 15;
const REDUCE_LOSS_PCTS = [-3, -5];
const REDUCE_TAKE_PCTS = [8];

/** 建议条目按档位严重度降序、同档按代码排序 */
function sortAdvice(items: AdviceItem[]): AdviceItem[] {
  return [...items].sort(
    (a, b) => ADVICE_SEVERITY[b.advice] - ADVICE_SEVERITY[a.advice] || a.code.localeCompare(b.code),
  );
}

function emptySummary(): AdviceResponse["summary"] {
  return { 强买: 0, 持有: 0, 减持: 0, 卖出: 0 };
}

function summarize(items: AdviceItem[]): AdviceResponse["summary"] {
  const summary = emptySummary();
  for (const it of items) summary[it.advice] += 1;
  return summary;
}

/**
 * 四档判定核心（可单测的纯函数部分）：
 * - ctx：风控体检上下文（pnlPercent / weightPercent 等，与 signals.ts 同口径）；
 * - hasExitSignal / hasBuySignal：当日 scan_results 该股的 exit / buy 信号；
 * - inPosition：该股当前是否持仓。
 * 返回档位与触发理由（reasons 可多条，档位已按优先级取舍）。
 */
export function decideAdvice(input: {
  ctx: PositionRiskContext;
  hasExitSignal: boolean;
  hasBuySignal: boolean;
  inPosition: boolean;
}): { advice: AdviceLevel; reasons: string[] } {
  const { ctx, hasExitSignal, hasBuySignal, inPosition } = input;
  const reasons: string[] = [];
  const pnl = ctx.pnlPercent;

  // 风控体检信号（与 signals.ts 风控体检完全同一套规则引擎）
  const riskSignals = evaluatePosition(ctx);
  const riskAction = riskSignals.find((s) => s.action !== "hold");

  // ---- 卖出：清仓线 或 当日 exit 信号 ----
  if (pnl != null && (pnl <= CLEAR_LOSS_PCT || pnl >= CLEAR_TAKE_PCT)) {
    reasons.push(pnl <= CLEAR_LOSS_PCT ? `${CLEAR_LOSS_PCT}%清仓线` : `+${CLEAR_TAKE_PCT}%止盈清仓线`);
  }
  if (riskAction?.action === "clear" && !reasons.some((r) => r.includes("清仓"))) {
    reasons.push(riskAction.rule);
  }
  if (hasExitSignal) {
    reasons.push("当日扫描离场信号");
  }
  if (reasons.length > 0) return { advice: "卖出", reasons };

  // ---- 减持：部分止盈/止损（含规则引擎的 reduce30/reduce50）----
  if (pnl != null) {
    if (REDUCE_LOSS_PCTS.some((p) => pnl <= p)) {
      const hit = REDUCE_LOSS_PCTS.find((p) => pnl <= p)!;
      reasons.push(`${hit}%止损减仓线`);
    } else if (REDUCE_TAKE_PCTS.some((p) => pnl >= p)) {
      reasons.push(`+8%止盈减仓线`);
    }
  }
  if (riskAction?.action === "reduce30" || riskAction?.action === "reduce50") {
    reasons.push(riskAction.rule);
  }
  if (reasons.length > 0) return { advice: "减持", reasons };

  // ---- 强买：当日 buy 信号 且 不在持仓 ----
  if (hasBuySignal && !inPosition) {
    return { advice: "强买", reasons: ["当日扫描买入信号"] };
  }

  // ---- 持有：持仓中、无上述信号、风控体检通过 ----
  if (inPosition) {
    return { advice: "持有", reasons: ["风控体检通过，继续持有"] };
  }

  // 非持仓且无买入信号：无建议输出（调用方过滤）
  return { advice: "持有", reasons: [] };
}

/**
 * 汇总某日的持仓建议：
 * 1. 当日 scan_results 的 buy/exit 信号按 code 聚合；
 * 2. 逐持仓做风控体检 + 四档判定；
 * 3. 非持仓但有 buy 信号的股票输出强买；
 * 4. summary 四档计数。
 */
/** 股票名称解析：stock_meta 表优先（侧车批2c已入库），缺省回退代码本身 */
export function lookupName(code: string): string | null {
  try {
    const row = getDb().prepare("SELECT name FROM stock_meta WHERE code = ?").get(code) as
      | { name: string | null }
      | undefined;
    return row?.name ?? null;
  } catch {
    return null;
  }
}
export async function buildAdvice(date: string): Promise<AdviceResponse> {
  const [view, scanRows] = await Promise.all([buildPositionsView(), Promise.resolve(getScanResults(date))]);
  const today = beijingToday();

  const exitCodes = new Set(scanRows.filter((r) => r.signal?.type === "exit").map((r) => r.code));
  const buyByCode = new Map<string, string[]>();
  /** 批3b N1 顺带小修：强买条目风控标注口径 — 扫描日 signal_json 已带 riskFlags/riskDowngraded，透传即可 */
  const riskByCode = new Map<
    string,
    { riskDowngraded?: boolean; riskFlags?: AdviceItem["riskFlags"] }
  >();
  for (const r of scanRows) {
    const sig = r.signal as (typeof r.signal & { riskDowngraded?: boolean; riskFlags?: AdviceItem["riskFlags"] }) | null;
    if (!sig || sig.type !== "buy") continue;
    const list = buyByCode.get(r.code) ?? [];
    if (sig.reason) list.push(sig.reason);
    buyByCode.set(r.code, list);
    // 同股多信号：保留优先（首个非降级结果的 flags；否则任取一份最新评估）
    if (!riskByCode.has(r.code) || sig.riskDowngraded) {
      riskByCode.set(r.code, { riskDowngraded: sig.riskDowngraded, riskFlags: sig.riskFlags });
    }
  }

  const byCode = new Map<string, AdviceItem>();

  // 批3a：风控规则评估（读表一次；表缺席/异常降级为空规则集，不崩建议链路）
  let riskRules: RiskRuleEvalInput[] = [];
  try {
    riskRules = rulesFromParams(loadEnabledRiskParams());
  } catch {
    riskRules = [];
  }

  const pushItem = (code: string, name: string, advice: AdviceLevel, reasons: string[], prebuilt?: AdviceItem) => {
    const mergedReasons = [...new Set(reasons.filter(Boolean))];
    if (mergedReasons.length === 0 && !prebuilt?.riskFlags?.length) return; // 无触发理由不输出（不虚造）
    const prev = byCode.get(code);
    if (prev && ADVICE_SEVERITY[prev.advice] >= ADVICE_SEVERITY[advice]) {
      // 已有更严重档位：只合并理由，不改档位
      prev.reasons = [...new Set([...prev.reasons, ...mergedReasons])];
      if (prebuilt?.riskFlags && !prev.riskFlags) prev.riskFlags = prebuilt.riskFlags;
      return;
    }
    if (prebuilt) {
      prebuilt.reasons = [...new Set([...(prebuilt.reasons ?? []), ...mergedReasons])];
      byCode.set(code, prebuilt);
      return;
    }
    byCode.set(code, { code, name, advice, reasons: mergedReasons, riskNote: RISK_NOTE });
  };

  // 1) 持仓逐条判定
  for (const p of view.positions) {
    const ctx: PositionRiskContext = {
      pnlPercent: p.pnlPercent,
      weightPercent: p.weightPercent,
      quantity: p.quantity,
      buyDate: p.buyDate,
      code: p.code,
      today,
    };
    const name = (p.quote?.name && p.quote.name !== "---" ? p.quote.name : p.name) || p.code;
    const { advice, reasons } = decideAdvice({
      ctx,
      hasExitSignal: exitCodes.has(p.code),
      hasBuySignal: buyByCode.has(p.code),
      inPosition: true,
    });
    const item: AdviceItem = { code: p.code, name, advice, reasons: [], riskNote: RISK_NOTE };
    if (riskRules.length > 0) {
      try {
        const rctx: RiskEvalContext = {
          positions: [{ code: p.code, sector: null, weightPercent: p.weightPercent }],
          monthlyTrades: null,
        };
        const results = evaluateRiskRules(riskRules, rctx);
        item.riskFlags = results
          .filter((r) => r.type !== "anomaly")
          .map((r) => ({
            rule: r.rule,
            status: r.status,
            message: r.message,
            ...(r.missingData ? { missingData: r.missingData } : {}),
          }));
        const hit = triggeredRuleNames(results);
        if (hit.length > 0) item.reasons.push(...hit.map((r) => `风控触发：${r}`));
      } catch (err) {
        console.warn(`[advice] 风控标注异常（建议原样保留）：${p.code} ${(err as Error).message ?? err}`);
      }
    }
    pushItem(p.code, name, advice, reasons, item);
  }

  // 2) 非持仓 + 当日 buy 信号 → 强买（名称用 stock_meta 回显，与推荐页一致；批3a 修 b）
  // 批3b N1：强买条目同样带风控标注 —— 直接透传当日扫描对该股的风控评估结果
  //（riskFlags / riskDowngraded 来自 signal_json；无评估数据时不标注，不虚造）。
  // T04（R04/C04）：强买是新入场出口，统一过 decisionGate（fail-closed 四硬规则）——
  // 被拒候选不发布（不出现在 items），决策落 decision 表待办可查；离场档（卖出/减持）
  // 单列不受否决。
  const heldCodes = new Set(view.positions.map((p) => p.code));
  for (const [code, reasons] of buyByCode) {
    if (heldCodes.has(code)) continue;
    const risk = riskByCode.get(code);
    const gate = decideEntry({
      code,
      signalType: "buy",
      // T04：validationId 由验证登记表按 (code, strategy) 定位——扫描/建议出口无验证
      // 上下文时传 null（S0 资格口径：无验证证明一律拒绝）；测试可先 registerValidation。
      validationId: lookupValidationFor(code),
      riskFlags: risk?.riskFlags ?? null,
      weightPercent: null,
      sector: null,
      traceId: `advice:${date}`,
      source: "advice",
    });
    if (!gate.allowed) {
      // 被拒候选不发布；决策已在 gate 内落 decision 表（可读决策，待办可查）
      continue;
    }
    if (risk?.riskFlags?.length || risk?.riskDowngraded) {
      pushItem(code, lookupName(code) || code, "强买", reasons, {
        code,
        name: lookupName(code) || code,
        advice: "强买",
        reasons: [],
        riskNote: RISK_NOTE,
        ...(risk.riskFlags?.length ? { riskFlags: risk.riskFlags } : {}),
      });
    } else {
      pushItem(code, lookupName(code) || code, "强买", reasons);
    }
  }

  const items = sortAdvice([...byCode.values()]);
  return { date, items, summary: summarize(items) };
}

/**
 * N2 今日推荐（推荐页数据）：当日 scan_results 的买入信号按策略分组聚合 + 统计条。
 * 无 scan_results 的日期返回空分组（空态由前端渲染）。
 */
export interface RecommendStock {
  code: string;
  name: string | null;
  reason: string | null;
  close: number | null;
  /** T04（历史内容）：已发布旧条目只读标原状态——false=「无资格/历史存档」口径，不作为可行动推荐 */
  eligible: boolean;
  /** 资格标注原因（eligible=false 时显式；数据不虚造） */
  eligibilityNote?: string;
}

export interface RecommendStrategyGroup {
  strategy: string;
  stocks: RecommendStock[];
}

export interface RecommendResponse {
  date: string;
  totalBuySignals: number;
  /** T04：有资格（gate 放行）条数——与 totalBuySignals 区分资格口径 */
  totalEligible: number;
  strategies: RecommendStrategyGroup[];
}

export async function buildRecommend(date: string): Promise<RecommendResponse> {
  const rows = getScanResults(date);
  const buys = rows.filter((r) => r.signal?.type === "buy");
  // T04：历史内容只读标原状态。S0 资格口径下，扫描出口无验证证明上下文——
  // 对每条 buy 信号跑 gate：allowed=false 的条目标「无资格/历史存档」（仍可查，不可行动）；
  // allowed=true（如显式登记过验证）才可作为可行动推荐。
  const { decideEntry } = await import("./decisionGate.js");
  const byStrategy = new Map<string, RecommendStock[]>();
  let eligibleCount = 0;
  for (const r of buys) {
    const gate = decideEntry({ code: r.code, signalType: "buy", validationId: null, weightPercent: null, sector: null, traceId: `recommend:${date}`, source: "recommend-history" });
    if (gate.allowed) eligibleCount += 1;
    const list = byStrategy.get(r.strategy) ?? [];
    list.push({
      code: r.code,
      name: lookupName(r.code),
      reason: r.signal.reason ?? null,
      close: r.signal.close ?? null,
      eligible: gate.allowed,
      ...(gate.allowed ? {} : { eligibilityNote: "无资格：未通过发布门禁（历史存档，不作为可行动推荐）" }),
    });
    byStrategy.set(r.strategy, list);
  }

  const strategies: RecommendStrategyGroup[] = [...byStrategy.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([strategy, stocks]) => ({
      strategy,
      stocks: stocks.sort((a, b) => a.code.localeCompare(b.code)),
    }));

  return { date, totalBuySignals: buys.length, totalEligible: eligibleCount, strategies };
}
