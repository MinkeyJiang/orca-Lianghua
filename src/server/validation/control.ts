/**
 * S2-T08 · 对照组 observational 三硬检查实现（src/server/validation/control.ts）
 * ================================
 * 协议 §5a + 任务书 §口径 a/b/c：对照组（海龟 N55 完整离场、量能过滤开关）= observational，
 * 不进 Ω 回归锁、不参与 x/25 判定；三重内部校验：
 * (a) 卖出笔数 N55 组 ≤ MA20 降级组；
 * (b) 同一买点逐回合离场日 N55 ≥ MA20——兼抓 §8.2 门控坑（N55 离场门控必须
 *     i ≥ max(lookback, exitLookback)=55；前 55 根内出现 N55 离场 = 门控未生效；
 *     第 55 根后深度跌破下轨仍无离场 = 门控永久抑制——两者都是实现错误信号）；
 * (c) 量能开启组 buyDates ⊆ 关闭组。
 *
 * 实现红线：
 * - backtest.ts / execution/ 零改动（T07 交付物禁改）：N55/量能为框架侧变体判定器，
 *   与主口径共用 createSignalEvaluator 的买入判定面（同一 import，不重写算法）；
 * - 仅框架校验使用；产出显式标 synthetic/framework-only（调用方登记）；
 * - DD/总收益只登记事实（结果元数据），不作错误信号；
 * - 零表写入（observational，不进回归锁）。
 */

import { createSignalEvaluator, type BacktestStrategy, type RawStrategySignal } from "../backtest.js";
import type { KlineRow } from "../../shared/types.js";

/** 对照组回合（同一买点 → 离场日对齐比较单元） */
export interface ControlRound {
  /** 回合序号（1 起，按买入顺序） */
  round: number;
  buyDate: string;
  exitDate: string | null;
}

/** N55 对照变体运行结果（框架侧） */
export interface N55VariantResult {
  mode: "ma20" | "n55";
  windowBars: number;
  buys: string[];
  sells: string[];
  /** 逐回合：买入日 → 离场日（同回合口径） */
  rounds: ControlRound[];
  /** 只登记事实，不作错误信号（协议 §5a②） */
  maxDrawdownPct: number;
  totalReturnPct: number;
}

/** 量能开关变体结果 */
export interface VolumeVariantResult {
  volumeFilter: boolean;
  windowBars: number;
  buyDates: string[];
}

export interface N55VariantOptions {
  mode: "ma20" | "n55";
  /** 主口径突破窗口（默认 20） */
  lookback?: number;
  /** N55 通道下轨窗口（默认 55）；ma20 模式忽略 */
  exitLookback?: number;
}

export interface VolumeVariantOptions {
  volumeFilter: boolean;
  /** 量能倍数（协议 §4：量能≥1.5×均量；默认 1.5） */
  volumeRatio?: number;
  /** 量均线窗口（默认 20） */
  volumeMa?: number;
}

/**
 * N55 对照变体判定（框架侧；同一 createSignalEvaluator 买入判定面）：
 * - mode="ma20"：主口径降级组——买入=收盘>前 lookback 日复权最高价；离场=收盘<MA20（同主口径引擎）；
 * - mode="n55"：对照组完整离场——买入同上；离场=收盘<N55 日最低价通道下轨（adjLow 通道，
 *   窗口不含当日），门控 i ≥ max(lookback, exitLookback)（§8.2 坑的正确实现形态）。
 * 简化撮合口径（对照组专用， observational）：T 收盘信号 → T+1 开盘执行；无阶梯/涨跌停
 * （对照组只做离场日/卖出笔数方向校验，不进判定，不与主口径组比数值）。
 */
export function computeN55Exits(rows: KlineRow[], opts: N55VariantOptions): N55VariantResult {
  const lookback = opts.lookback ?? 20;
  const exitLookback = opts.exitLookback ?? 55;
  const data = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const closes = data.map((r) => r.qfqPrice ?? r.close);
  const gate = opts.mode === "n55" ? Math.max(lookback, exitLookback) : Math.max(lookback, 20);

  const buyEvaluator = createSignalEvaluator(data, {
    strategy: "breakout" as BacktestStrategy,
    lookback,
    slow: 20,
  });

  let holding = false;
  let entryIdx = -1;
  const buys: string[] = [];
  const sells: string[] = [];
  const rounds: ControlRound[] = [];
  let roundNo = 0;
  let equity = 10000;
  let peak = equity;
  let maxDd = 0;
  const entryPriceAt = (i: number): number => data[i]!.open * (data[i]!.qfqPrice && data[i]!.close ? data[i]!.qfqPrice / data[i]!.close : 1);

  // 离场判定（收盘信号 → 次日开盘执行；与主口径同节拍）
  let pendingExit = false;
  let pendingExitIdx = -1;
  let pendingBuy = false;
  let pendingBuyIdx = -1;

  for (let i = 0; i < data.length; i++) {
    const row = data[i]!;
    // ---- 开盘：执行昨日待执行动作 ----
    if (holding && pendingExit) {
      const exitDate = row.date;
      sells.push(exitDate);
      const r = rounds[rounds.length - 1]!;
      r.exitDate = exitDate;
      holding = false;
      pendingExit = false;
      void pendingExitIdx;
    } else if (!holding && pendingBuy) {
      buys.push(row.date);
      roundNo++;
      rounds.push({ round: roundNo, buyDate: row.date, exitDate: null });
      holding = true;
      entryIdx = i;
      pendingBuy = false;
      void pendingBuyIdx;
    }
    // ---- 收盘：产生次日待执行 ----
    if (i < data.length - 1) {
      if (holding) {
        if (opts.mode === "ma20") {
          // 与主口径一致：收盘 < MA(slow=20) → 离场
          const ma = smaOf(closes, 20, i);
          if (ma != null && closes[i]! < ma) {
            pendingExit = true;
            pendingExitIdx = i;
          }
        } else {
          // N55 通道下轨：收盘 < min(adjLow[i-exitLookback..i-1])；门控 i ≥ max(lookback, exitLookback)
          if (i >= gate) {
            let ll = Number.POSITIVE_INFINITY;
            for (let k = i - exitLookback; k < i; k++) {
              const r = data[k]!;
              const ratio = r.qfqPrice && r.close ? r.qfqPrice / r.close : 1;
              ll = Math.min(ll, r.low * ratio);
            }
            if (closes[i]! < ll) {
              pendingExit = true;
              pendingExitIdx = i;
            }
          }
        }
      } else {
        // 买入判定面：主口径 evaluator（同 import，不重写）
        const sigs: RawStrategySignal[] = buyEvaluator(i);
        if (sigs.some((s) => s.type === "buy")) {
          pendingBuy = true;
          pendingBuyIdx = i;
        }
      }
    }
    // 净值曲线（对照面简化：收盘计价，无费用——只登记事实）
    if (holding) {
      equity = 10000 * (entryPriceAt(entryIdx) !== 0 ? closes[i]! / entryPriceAt(entryIdx) : 1);
    }
    peak = Math.max(peak, equity);
    maxDd = Math.max(maxDd, peak > 0 ? ((peak - equity) / peak) * 100 : 0);
  }

  const totalRet = ((equity - 10000) / 10000) * 100;
  return {
    mode: opts.mode,
    windowBars: data.length,
    buys,
    sells,
    rounds,
    maxDrawdownPct: Math.round(maxDd * 100) / 100,
    totalReturnPct: Math.round(totalRet * 100) / 100,
  };
}

/**
 * 量能过滤开关对照（协议 §4 ma_cross 量能开关）：关闭组=主口径 ma_cross 金叉买点；
 * 开启组=金叉 ∧ 量能≥volumeRatio×MA(volume, volumeMa)（框架侧过滤，不改引擎）。
 */
export function computeVolumeFilteredBuys(rows: KlineRow[], opts: VolumeVariantOptions): VolumeVariantResult {
  const volumeRatio = opts.volumeRatio ?? 1.5;
  const volumeMa = opts.volumeMa ?? 20;
  const data = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const evaluator = createSignalEvaluator(data, { strategy: "ma_cross" as BacktestStrategy, fast: 5, slow: 20 });
  const buyDates: string[] = [];
  for (let i = 0; i < data.length; i++) {
    const sigs = evaluator(i);
    if (!sigs.some((s) => s.type === "buy")) continue;
    if (opts.volumeFilter) {
      const vols = data.map((r) => r.volume ?? 0);
      const ma = smaOf(vols as unknown as number[], volumeMa, i);
      if (ma == null) continue; // 量均线不足 → 过滤不开仓（更严）
      const v = data[i]!.volume ?? 0;
      if (!(v >= volumeRatio * ma)) continue;
    }
    buyDates.push(data[i]!.date);
  }
  return { volumeFilter: opts.volumeFilter, windowBars: data.length, buyDates };
}

/** 三重内部校验聚合（协议 §5a② a/b/c 全跑，返回逐项判定；调用方登记 synthetic/framework-only） */
export function compareControlVariants(v: {
  ma20: N55VariantResult;
  n55: N55VariantResult;
  volumeOff: VolumeVariantResult;
  volumeOn: VolumeVariantResult;
  /** 合成 K 线（与 computeN55Exits 同一序列）：§8.2 门控坑检测需窗口索引面（PM 退回修 2） */
  rows: KlineRow[];
}): {
  sellsOk: boolean;
  exitDateOk: boolean;
  buyDatesSubsetOk: boolean;
  gateOk: boolean;
  facts: { n55MaxDdPct: number; ma20MaxDdPct: number; n55TotalPct: number; ma20TotalPct: number };
  synthetic: "synthetic/framework-only";
} {
  const sellsOk = v.n55.sells.length <= v.ma20.sells.length;
  const maByRound = new Map(v.ma20.rounds.map((r) => [r.round, r]));
  let exitDateOk = true;
  for (const r of v.n55.rounds) {
    const m = maByRound.get(r.round);
    if (m && r.exitDate != null && m.exitDate != null && r.exitDate < m.exitDate) {
      exitDateOk = false;
      break;
    }
  }
  const offSet = new Set(v.volumeOff.buyDates);
  const buyDatesSubsetOk = v.volumeOn.buyDates.every((d) => offSet.has(d));
  // §8.2 门控坑检测（真实计算，PM 退回修 2）：用 rows 建 date→idx 索引，逐回合离场
  // idx 必须 ≥ max(lookback, exitLookback)-1（0 基 54）——早于门控的 N55 离场 = 门控未生效
  // （坏结果必须 gateOk=false）；exitDate 早于 buyDate、离场日不在窗口内同样红（fail-closed）。
  const gate = 55 - 1; // max(lookback=20, exitLookback=55) - 1，0 基
  const dateIdx = new Map<string, number>();
  for (let i = 0; i < v.rows.length; i++) dateIdx.set(v.rows[i]!.date, i);
  let gateOk = true;
  for (const r of v.n55.rounds) {
    if (r.exitDate == null) continue;
    if (r.exitDate < r.buyDate || !dateIdx.has(r.exitDate) || dateIdx.get(r.exitDate)! < gate) {
      gateOk = false;
      break;
    }
  }
  return {
    sellsOk,
    exitDateOk,
    buyDatesSubsetOk,
    gateOk,
    facts: {
      n55MaxDdPct: v.n55.maxDrawdownPct,
      ma20MaxDdPct: v.ma20.maxDrawdownPct,
      n55TotalPct: v.n55.totalReturnPct,
      ma20TotalPct: v.ma20.totalReturnPct,
    },
    synthetic: "synthetic/framework-only",
  };
}

function smaOf(values: number[], period: number, endIdx: number): number | null {
  if (endIdx < period - 1) return null;
  let sum = 0;
  for (let i = endIdx - period + 1; i <= endIdx; i++) sum += values[i] ?? 0;
  return sum / period;
}
