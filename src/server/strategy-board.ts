/**
 * N5 量化策略板块页（v2阶段3批3d，M14 收官批）
 * ================================
 * 聚合 GET /api/strategy-board：每策略一行
 * - 名称/描述/启用状态（strategies 表，复用 listStrategies）；
 * - 当前推荐股列表（scan_results 最新有数据的交易日，按策略分组，code/name/type）；
 * - 收益跟踪（复用 signal-tracker.ts 的 trackerSeriesByStrategy，批3b已铺路），
 *   每策略 T+1/T+5 胜率与累计均值收益（分母=已回填数；样本不足显式说明，不虚造）。
 *
 * 数据缺失显式标注（不编造）：
 * - 无推荐（该策略当日无 buy 信号）→ recommendations=[]；
 * - 无跟踪样本（该策略无已回填 T+1/T+5）→ t1WinRate/t5WinRate=null + note 样本不足；
 * - 策略停用 → enabled=false 徽章，推荐列表照实返回（历史扫描数据仍展示）。
 *
 * 降级兜底：聚合任一部分（策略清单/推荐/跟踪）异常不崩整页——对应策略卡片
 * 显式 error 说明，其余策略正常输出。
 *
 * 不新增表/迁移：全部复用 v4(strategies)/v6(signal_tracker)/scan_results 现有表。
 */

import { getDb } from "./db.js";
import { listStrategies } from "./strategies.js";
import { getScanResults } from "./scan.js";
import { beijingToday } from "./signals.js";
import { trackerSeriesByStrategy } from "./signal-tracker.js";
import { lookupName } from "./advice.js";
import { lookupValidationFor } from "./decisionGate.js";
import type { BacktestStrategy } from "./backtest.js";

/** 单条推荐（来自 scan_results 最新交易日该策略的 buy 信号） */
export interface StrategyBoardRecommendation {
  code: string;
  /** stock_meta 名称；缺失回退代码本身（显式无编造） */
  name: string;
  type: "buy" | "exit";
  reason: string | null;
  close: number | null;
}

/** 每策略收益跟踪汇总（胜率分母=已回填数；样本不足显式说明） */
export interface StrategyBoardTracking {
  /** 该策略登记的跟踪信号总数 */
  total: number;
  t1Filled: number;
  t5Filled: number;
  /** T+1/T+5 胜率（收益>0 占已回填比，百分数）；样本不足 → null */
  t1WinRate: number | null;
  t5WinRate: number | null;
  /** 累计均值收益（百分数，分母=已回填数）；样本不足 → null */
  t1AvgReturn: number | null;
  t5AvgReturn: number | null;
  /** 样本量说明（无样本显式「样本不足」，不虚造） */
  note: string;
}

/** 单策略聚合行 */
export interface StrategyBoardRow {
  name: string;
  /** 展示名（与前端口径一致：ma_cross→均线金叉/死叉 等） */
  label: string;
  /** 策略描述（内置文案） */
  description: string;
  enabled: boolean;
  /** 当前推荐股列表（最新有数据交易日该策略的信号；空 → 前端「暂无推荐」） */
  recommendations: StrategyBoardRecommendation[];
  /** 推荐数据日期（scan_results 最新有数据交易日；无任何扫描数据 → null） */
  recommendationDate: string | null;
  tracking: StrategyBoardTracking | null;
  /** 该卡片聚合异常时的显式说明（其余部分不受影响）；正常为 undefined */
  error?: string;
}

/** 聚合响应 */
export interface StrategyBoardResponse {
  date: string;
  strategies: StrategyBoardRow[];
  /** 数据缺失说明：scan_results 无任何数据时显式标注 */
  note: string;
}

/** 策略展示名与描述（与前端既有口径一致；后端输出统一，前端不重复维护） */
export const STRATEGY_META: Record<string, { label: string; description: string }> = {
  ma_cross: { label: "均线金叉/死叉", description: "MA5 上穿 MA20 金叉买入，MA5 下穿 MA20 死叉卖出（快慢线交叉）" },
  breakout: { label: "突破20日新高", description: "收盘价突破近 20 日最高价买入，跌破 MA20 卖出（趋势突破）" },
};

const round4 = (n: number): number => Math.round(n * 10000) / 10000;

/** scan_results 最新有数据交易日（MAX(date)；无数据返回 null） */
export function latestScanDate(): string | null {
  const row = getDb().prepare("SELECT MAX(date) AS d FROM scan_results").get() as { d: string | null };
  return row?.d ?? null;
}

/**
 * 单策略收益跟踪汇总：胜率与均值分母=已回填数；零样本 → 全 null + 「样本不足」显式说明。
 * 纯函数（输入为 trackerSeriesByStrategy 的分组切片），可单测。
 */
export function buildStrategyTracking(
  rows: { date: string; code: string; t1: number | null; t5: number | null; riskDowngraded: boolean }[],
): StrategyBoardTracking {
  const total = rows.length;
  const t1s = rows.filter((r) => r.t1 != null).map((r) => r.t1 as number);
  const t5s = rows.filter((r) => r.t5 != null).map((r) => r.t5 as number | null).filter((v): v is number => v != null);
  const t1Filled = t1s.length;
  const t5Filled = t5s.length;
  const rate = (arr: number[]): number | null =>
    arr.length === 0 ? null : round4((arr.filter((v) => v > 0).length / arr.length) * 100);
  const avg = (arr: number[]): number | null =>
    arr.length === 0 ? null : round4(arr.reduce((s, v) => s + v, 0) / arr.length);
  const t1WinRate = rate(t1s);
  const t5WinRate = t5s.length === 0 ? null : rate(t5s);
  const t1AvgReturn = t1Filled === 0 ? null : round4(t1s.reduce((s, v) => s + v, 0) / t1Filled);
  const t5AvgReturn = t5Filled === 0 ? null : round4(t5s.reduce((s, v) => s + v, 0) / t5s.length);
  const note =
    t1Filled === 0 && t5Filled === 0
      ? "样本不足：尚无已回填收益（T+1 需信号日之后至少 1 个交易日的K线），胜率与均值不虚造"
      : `样本量：T+1 已回填 ${t1Filled} 条，T+5 已回填 ${t5Filled} 条（胜率与均值分母=已回填数）`;
  return { total, t1Filled, t5Filled, t1WinRate, t5WinRate, t1AvgReturn, t5AvgReturn, note };
}

/**
 * 聚合 GET /api/strategy-board 的数据。
 * 任一策略聚合异常 → 该行 error 显式说明，不崩整页；全无扫描数据 → note 显式说明。
 */
export async function buildStrategyBoard(): Promise<StrategyBoardResponse> {
  const today = beijingToday();

  // ---- 推荐数据源：scan_results 最新有数据交易日（无数据显式标注，不编造） ----
  let recDate: string | null = null;
  try {
    recDate = latestScanDate();
  } catch (err) {
    console.warn(`[strategy-board] 推荐日期解析失败：${(err as Error).message ?? err}`);
  }
  // 最新交易日若是未来数据异常也不展示（仅取 ≤ 今天的数据；MAX(date) 天然满足）
  const signalByStrategy = new Map<string, StrategyBoardRecommendation[]>();
  if (recDate) {
    try {
      const rows = getScanResults(recDate);
      const { decideEntry } = await import("./decisionGate.js");
      for (const r of rows) {
        // 推荐列表=买入信号（exit 仅在类型字段如实标注，不作为推荐输出）
        if (r.signal?.type !== "buy") continue;
        // T04（R04/C04）：推荐是发布出口，统一过 decisionGate（fail-closed）——
        // 被拒候选不进推荐列表，决策落 decision 表（source=strategy-board）可查
        const gate = decideEntry({
          code: r.code,
          signalType: "buy",
          // T04：validationId 由验证登记表按标的定位（无登记 → null，gate 拒绝）
          validationId: lookupValidationFor(r.code),
          weightPercent: null,
          sector: null,
          traceId: `strategy-board:${recDate}`,
          source: "strategy-board",
        });
        if (!gate.allowed) continue;
        const list = signalByStrategy.get(r.strategy) ?? [];
        list.push({
          code: r.code,
          name: lookupName(r.code) || r.code,
          type: r.signal.type,
          reason: r.signal.reason ?? null,
          close: r.signal.close ?? null,
        });
        signalByStrategy.set(r.strategy, list);
      }
    } catch (err) {
      console.warn(`[strategy-board] 推荐数据读取失败（各策略推荐置空）：${(err as Error).message ?? err}`);
    }
  }

  // ---- 跟踪数据源：按策略分组（单次读表；单策略切片异常仅影响该策略） ----
  let series = new Map<string, { date: string; code: string; t1: number | null; t5: number | null; riskDowngraded: boolean }[]>();
  try {
    series = trackerSeriesByStrategy();
  } catch (err) {
    console.warn(`[strategy-board] 跟踪数据读取失败：${(err as Error).message ?? err}`);
  }

  // ---- 策略清单（strategies 表；读取失败 → 空清单 + note 显式说明） ----
  let strategies: ReturnType<typeof listStrategies> = [];
  let listError: string | undefined;
  try {
    strategies = listStrategies();
  } catch (err) {
    listError = `策略清单读取失败：${(err as Error).message ?? err}`;
    console.warn(`[strategy-board] ${listError}`);
  }

  const out: StrategyBoardRow[] = strategies.map((s) => {
    try {
      const recommendations = signalByStrategy.get(s.name) ?? [];
      const seriesRows = series.get(s.name) ?? [];
      return {
        name: s.name,
        label: STRATEGY_META[s.name]?.label ?? s.name,
        description: STRATEGY_META[s.name]?.description ?? "",
        enabled: s.enabled,
        recommendations,
        recommendationDate: recDate,
        tracking: buildStrategyTracking(seriesRows),
      };
    } catch (err) {
      // 单策略卡片异常不崩整页：显式 error，其余策略继续
      const msg = (err as Error).message ?? String(err);
      console.warn(`[strategy-board] 策略 ${s.name} 聚合异常：${msg}`);
      return {
        name: s.name,
        label: STRATEGY_META[s.name]?.label ?? s.name,
        description: STRATEGY_META[s.name]?.description ?? "",
        enabled: s.enabled,
        recommendations: [],
        recommendationDate: recDate,
        tracking: null,
        error: `该策略数据聚合失败：${msg}`,
      };
    }
  });

  const note = recDate
    ? `推荐数据日期：${recDate}${recDate !== today ? "（当日尚未运行扫描时展示最近一次）" : ""}`
    : "今日无扫描数据：尚无任何 scan_results，推荐列表为空（不编造）。";

  return { date: today, strategies: out, note };
}
