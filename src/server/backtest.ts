import type { KlineRow } from "../shared/types.js";
import { isT0Instrument, LOT_SIZE } from "../shared/rules.js";

export type BacktestStrategy = "ma_cross" | "breakout";

export interface BacktestParams {
  /** 回测品种的规范化代码（如 SH600519 / SH510500），用于品种级成本模型与 T+0 判定；缺省从 K 线行推断 */
  code?: string;
  strategy: BacktestStrategy;
  initialCapital: number;
  /** 每次买入使用总权益的比例（新仓 ≤ 50% 纪律的默认值） */
  positionPct?: number;
  /** ma_cross: 快线（默认 5） */
  fast?: number;
  /** ma_cross: 慢线（默认 20）；breakout: 均线离场参照（默认 20） */
  slow?: number;
  /** breakout: 前视高点窗口（默认 20） */
  lookback?: number;
  /** 单边佣金率，默认 0.0003（万一档） */
  feeRate?: number;
  /** 单笔最低佣金，默认 5 元 */
  minFee?: number;
  /** 卖出印花税率，默认 0.0005（万 5，仅 A股股票卖出时收取）；ETF 为 0 */
  stampTaxRate?: number;
  /**
   * 单边滑点（比例，正数=买贵卖便宜），默认 0（不启用）。
   * 例如 0.001 表示成交价不利偏移 0.1%。
   */
  slippageRate?: number;
  /** 是否施加涨跌停约束（±10% 主板/ETF，±20% 创业板科创板），默认 true */
  limitUpDown?: boolean;
}

export interface BacktestTrade {
  date: string;
  action: "buy" | "sell";
  shares: number;
  price: number;
  fee: number;
  reason: string;
  /** 卖出时的已实现盈亏（元） */
  realizedPnl?: number;
  /** 买入→全部平仓的完整回合号（A：胜率/平仓数按此计） */
  round: number;
}

export interface EquityPoint {
  date: string;
  equity: number;
}

export interface BacktestResult {
  strategy: BacktestStrategy;
  initialCapital: number;
  finalEquity: number;
  totalReturnPercent: number;
  maxDrawdownPercent: number;
  buyHoldReturnPercent: number;
  winRatePercent: number | null;
  closedTrades: number;
  tradeCount: number;
  trades: BacktestTrade[];
  equity: EquityPoint[];
  startDate: string | null;
  endDate: string | null;
  /** 回测品种代码（规范化） */
  code?: string;
  /** 品种类别：ETF 免印花税、无最低佣金；股票含全部费用 */
  instrumentType: "stock" | "etf";
  /** 是否 T+0 品种（债券/货币/黄金/跨境 ETF） */
  t0: boolean;
  /** 实际生效的滑点率（0 = 未启用） */
  slippageRate: number;
  /** 是否启用涨跌停约束 */
  limitUpDown: boolean;
}

interface OpenState {
  shares: number;
  avgCost: number;
  /** 当前持仓的建仓回合号 */
  round: number;
  /** 本回合已触发过的阶梯档位（每档每回合只触发一次；回合清仓后随新买入重新武装） */
  ladderFired: {
    reduce3: boolean; // 止损减30%（-3%）
    reduce5: boolean; // 止损减半（-5%）
    reduce8: boolean; // 止盈减半（+8%）
    stopAll8: boolean; // 止损清仓（-8%）
    takeAll15: boolean; // 止盈清仓（+15%）
  };
}

/** 原始策略信号（当日收盘判定；回测于 T+1 开盘执行，扫描直接落库） */
export interface RawStrategySignal {
  type: "buy" | "exit";
  reason: string;
}

export interface SignalStrategyParams {
  strategy: BacktestStrategy;
  fast?: number;
  slow?: number;
  lookback?: number;
}

/**
 * 构造策略信号判定器（回测主循环与全市场扫描 scan.ts 共用，算法不重写）：
 * - data 必须按 date 升序；判定器对第 i 根“当日收盘”做信号判定；
 * - ma_cross：MA(fast) 上穿/下穿 MA(slow) → buy/exit；
 * - breakout：收盘突破前 lookback 日最高价 → buy；收盘跌破 MA(slow) → exit。
 * 返回原始信号列表（不带持仓状态过滤，回测主循环自行按持仓取舍）。
 */
export function createSignalEvaluator(
  data: KlineRow[],
  params: SignalStrategyParams,
): (i: number) => RawStrategySignal[] {
  const fast = params.fast ?? 5;
  const slow = params.slow ?? 20;
  const lookback = params.lookback ?? 20;
  const closes = data.map(backtestClose);
  return (i: number): RawStrategySignal[] => {
    const sigs: RawStrategySignal[] = [];
    if (i < 0 || i >= data.length) return sigs;
    const row = data[i]!;
    if (params.strategy === "ma_cross") {
      const f1 = sma(closes, fast, i);
      const s1 = sma(closes, slow, i);
      const f0 = i > 0 ? sma(closes, fast, i - 1) : null;
      const s0 = i > 0 ? sma(closes, slow, i - 1) : null;
      if (f1 != null && s1 != null && f0 != null && s0 != null) {
        if (f0 <= s0 && f1 > s1) sigs.push({ type: "buy", reason: `均线金叉（MA${fast} 上穿 MA${slow}）` });
        if (f0 >= s0 && f1 < s1) sigs.push({ type: "exit", reason: `均线死叉（MA${fast} 下穿 MA${slow}）` });
      }
    } else {
      // breakout：突破前 lookback 日最高价买入；跌破 MA(slow) 清仓
      // （复验②：高点窗口用复权后 high，保持"突破最高价"而非"最高收盘价"的原语义）
      if (i >= lookback) {
        let hh = -Infinity;
        for (let k = i - lookback; k < i; k++) hh = Math.max(hh, adjHigh(data[k]!));
        const maExit = sma(closes, slow, i);
        if (backtestClose(row) > hh) sigs.push({ type: "buy", reason: `突破${lookback}日新高` });
        if (maExit != null && backtestClose(row) < maExit) {
          sigs.push({ type: "exit", reason: `跌破 MA${slow}` });
        }
      }
    }
    return sigs;
  };
}

function sma(values: number[], period: number, endIdx: number): number | null {
  if (endIdx < period - 1) return null;
  let sum = 0;
  for (let i = endIdx - period + 1; i <= endIdx; i++) sum += values[i] ?? 0;
  return sum / period;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 复权换算比（复验修订）：qfqPrice 有值时用 qfqPrice/close（把该行全部价格统一缩放到
 * qfq 口径），否则 1（无预计算值时该行保持原始价，避免引入未定义的因子假设）。
 */
function qfqRatio(r: KlineRow): number {
  const q = r.qfqPrice;
  if (q != null && Number.isFinite(q) && q > 0 && r.close > 0) return q / r.close;
  return 1;
}

/**
 * 回测全链路前复权口径（批1a，复验修订）：
 * - close 序列（均线/止盈止损/buy-hold）用 qfqPrice（无则回退 close）；
 * - 成交价（open）与高点窗口（high）同口径换算：adjOpen = open × (qfqPrice/close)，
 *   adjHigh = high × 同一 ratio；无 qfqPrice 的行 ratio=1（原始价），
 *   保证 avgCost、equity、realizedPnl、buyHold 全部同一口径，跨除权日不被除权跳空扭曲。
 * - trades 里的 price 为 qfq 口径（与 equity/收益一致；成交额、费用、股数不受影响）。
 */
function adjOpen(r: KlineRow): number {
  return r.open * qfqRatio(r);
}

function adjHigh(r: KlineRow): number {
  return r.high * qfqRatio(r);
}

function backtestClose(r: KlineRow): number {
  const q = r.qfqPrice;
  if (q != null && Number.isFinite(q) && q > 0) return q;
  return r.close;
}

/** 沪市 ETF（51/56/58 开头）与深市 ETF（15 开头）。 */
export function isEtfCode(code: string): boolean {
  const c = code.toUpperCase();
  return /^SH(51|56|58)/.test(c) || /^SZ15/.test(c);
}

/**
 * 按品种计算费用（①）：股票买入佣金=费率、最低佣金；ETF 费率与最低佣金均为 0。
 */
function buyFee(amount: number, p: { feeRate: number; minFee: number }): number {
  return Math.max(amount * p.feeRate, p.minFee);
}

/**
 * 按品种计算卖出费用（①）：股票=佣金+卖出印花税；ETF 全免。
 */
function sellFee(amount: number, p: { feeRate: number; minFee: number; stampTaxRate: number }): number {
  return Math.max(amount * p.feeRate, p.minFee) + amount * p.stampTaxRate;
}

function maxDrawdownPct(equity: number[]): number {
  let peak = equity[0] ?? 0;
  let maxDd = 0;
  for (const v of equity) {
    if (v > peak) peak = v;
    if (peak > 0) {
      const dd = (peak - v) / peak;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return round2(maxDd * 100);
}

/**
 * 涨跌停约束（⑥）：以当日开盘价为昨收近似，A股主板/ETF ±10%，创业板(30)/科创板(68) ±20%。
 * 没有真实昨收字段（kline 未存），用开盘价近似不改变约束的实际作用（开盘价本身在涨跌停内）。
 */
function limitRange(code: string | undefined, row: KlineRow): { min: number; max: number } {
  const c = (code ?? "").toUpperCase();
  const m = /^(SH|SZ)(\d{6})$/.exec(c);
  let pct = 0.1;
  if (m?.[1] && m[2]) {
    if (m[1] === "SH" && m[2].startsWith("68")) pct = 0.2;
    else if (m[1] === "SZ" && m[2].startsWith("30")) pct = 0.2;
  }
  const ref = row.open;
  return { min: ref * (1 - pct), max: ref * (1 + pct) };
}

/**
 * 事件驱动的简化回测：
 * - 信号在 T 日收盘判定，T+1 开盘成交（避免未来函数）
 * - 止损/止盈阶梯在每日收盘检查，次日开盘执行；同日多个离场信号合并为一次清仓（④）
 * - 阶梯每档每买入回合只触发一次（afb5e43 复验②）：价格持续停在档位区间不再重复减仓；
 *   回合清仓后状态随回合结束重置，清仓后新买入=新回合，阶梯重新武装
 * - 只做单票单仓位；有持仓时忽略新的买入信号
 * - 整数手（100 股/份）撮合；减仓不足一手时并入一次清仓（⑤）
 * - 成本模型按品种区分（①）：股票=佣金(万2.5, 最低5元)+卖出印花税(万5)；ETF=免印花税、无佣金
 * - 可配置滑点与涨跌停约束（⑥）
 * - 胜率/平仓数按"买入→全部平仓"完整回合计（A）：部分减仓不计平仓、不计胜
 */
export function runBacktest(rows: KlineRow[], params: BacktestParams): BacktestResult {
  if (rows.length < 5) throw new Error("K线数据不足（至少 5 根）");
  const data = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  // 全链路前复权口径（复验修订①）：均线/突破/止盈止损/成交价/权益/已实现盈亏统一 qfq 口径，
  // 保证跨除权日不被除权跳空当成亏损；无 qfqPrice 的行按原价（ratio=1），既有语义不回退。
  const closes = data.map(backtestClose);
  const positionPct = Math.min(Math.max(params.positionPct ?? 0.5, 0.05), 1);
  const fast = params.fast ?? 5;
  const slow = params.slow ?? 20;
  const lookback = params.lookback ?? 20;
  const code = params.code ?? data[0]?.code ?? "";
  const isEtf = isEtfCode(code);
  const t0 = isT0Instrument(code);
  const slippageRate = Math.max(params.slippageRate ?? 0, 0);
  const limitUpDown = params.limitUpDown ?? true;

  // 成本模型（①）：股票 = 佣金(费率,最低5元) + 卖出印花税(万5)；ETF = 全免
  const feeRate = isEtf ? 0 : Math.max(params.feeRate ?? 0.00025, 0);
  const minFee = isEtf ? 0 : Math.max(params.minFee ?? 5, 0);
  const stampTaxRate = isEtf ? 0 : Math.max(params.stampTaxRate ?? 0.0005, 0);

  let cash = params.initialCapital;
  // 用对象属性而不是裸变量：闭包内的赋值不会被 TS 控制流跟踪
  const st: { open: OpenState | null } = { open: null };
  const trades: BacktestTrade[] = [];
  const equity: EquityPoint[] = [];

  /** 待执行动作（T 收盘产生 → T+1 开盘执行） */
  let pendingBuy: string | null = null;
  // ④ 同日产生的多个离场意图合并为一个待执行离场（不再分离"减仓"与"清仓"两条流水线）
  let pendingExit: { sellAll: boolean; reduceShares: number; reason: string } | null = null;
  let roundCounter = 0;
  /** 新建仓回合的阶梯档位触发状态（全部未触发） */
  const freshLadder = () => ({
    reduce3: false,
    reduce5: false,
    reduce8: false,
    stopAll8: false,
    takeAll15: false,
  });

  const doBuy = (i: number, reason: string) => {
    const r = data[i];
    if (!r) return;
    const raw = adjOpen(r); // qfq 口径成交价（复验①）
    if (!Number.isFinite(raw) || raw <= 0) return;
    // 滑点（⑥）：买入成交价 = 开盘价 × (1 + 滑点)；涨跌停约束开启时夹到限价区间内
    const lim = limitRange(code, r);
    const slipped = raw * (1 + slippageRate);
    const price = limitUpDown ? Math.max(Math.min(slipped, lim.max), lim.min) : slipped;
    if (price <= 0) return;
    const cur = st.open;
    const totalEquity = cash + (cur ? cur.shares * price : 0);
    const budget = totalEquity * positionPct;
    let shares = Math.floor(budget / price / LOT_SIZE) * LOT_SIZE;
    while (shares > 0) {
      const amt = shares * price;
      const fee = Math.max(amt * feeRate, minFee);
      if (amt + fee <= cash) break;
      shares -= LOT_SIZE;
    }
    if (shares <= 0) return;
    const amount = shares * price;
    const fee = Math.max(amount * feeRate, minFee);
    if (amount + fee > cash) return;
    cash -= amount + fee;
    st.open = cur
      ? {
          shares: cur.shares + shares,
          avgCost: (cur.avgCost * cur.shares + amount) / (cur.shares + shares),
          round: cur.round,
          ladderFired: cur.ladderFired,
        }
      : { shares, avgCost: amount / shares, round: ++roundCounter, ladderFired: freshLadder() };
    trades.push({ date: r.date, action: "buy", shares, price: round2(price), fee: round2(fee), reason, round: st.open.round });
  };

  const doSell = (i: number, sharesToSell: number, reason: string) => {
    const r = data[i];
    if (!r) return;
    const cur = st.open;
    if (!cur || sharesToSell <= 0) return;
    const raw = adjOpen(r); // qfq 口径成交价，与 avgCost 同口径（复验①）
    if (!Number.isFinite(raw) || raw <= 0) return;
    // 滑点（⑥）：卖出成交价 = 开盘价 × (1 - 滑点)；涨跌停约束开启时夹到限价区间内
    const lim = limitRange(code, r);
    const slipped = raw * (1 - slippageRate);
    const price = limitUpDown ? Math.max(Math.min(slipped, lim.max), lim.min) : slipped;
    if (price <= 0) return;
    const shares = Math.min(sharesToSell, cur.shares);
    const amount = shares * price;
    const fee = Math.max(amount * feeRate, minFee) + amount * stampTaxRate;
    const realized = (price - cur.avgCost) * shares - fee;
    cash += amount - fee;
    cur.shares -= shares;
    trades.push({
      date: r.date,
      action: "sell",
      shares,
      price: round2(price),
      fee: round2(fee),
      reason,
      realizedPnl: round2(realized),
      round: cur.round,
    });
    if (cur.shares === 0) st.open = null;
  };

  // 信号判定器：与全市场扫描（scan.ts）共用，算法不重写；主循环内按日调用
  const evaluate = createSignalEvaluator(data, params);

  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    if (!row) break;
    // ---- 开盘：执行昨日产生的待执行动作（离场与买入同日互斥：有持仓只执行离场）----
    if (st.open && pendingExit) {
      const exit = pendingExit;
      pendingExit = null;
      const cur = st.open;
      if (!cur) break;
      if (exit.sellAll || exit.reduceShares <= 0) {
        doSell(i, cur.shares, exit.reason);
      } else {
        doSell(i, Math.min(exit.reduceShares, cur.shares), exit.reason);
      }
    }
    if (!st.open && pendingBuy) {
      doBuy(i, pendingBuy);
      pendingBuy = null;
    }

    // ---- 收盘：检查止盈止损阶梯（A 股纪律；只产生一个待执行离场意图，同日合并）----
    // 每档每买入回合只触发一次（afb5e43 复验②）：先扣减/清仓执行后，减仓档随持仓缩量而消失，
    // 但价格持续停留在同一带内时，收盘重检不得对同一档反复触发。
    if (st.open) {
      const pnlRef = backtestClose(row);
      const pnlPct = (pnlRef - st.open.avgCost) / st.open.avgCost;
      const fired = st.open.ladderFired;
      let sellAll: string | null = null;
      let reduceReason: string | null = null;
      let reduceRatio = 0;
      if (pnlPct <= -0.08) {
        if (!fired.stopAll8) {
          fired.stopAll8 = true;
          sellAll = "止损清仓（-8%）";
        }
      } else if (pnlPct <= -0.05) {
        if (!fired.reduce5) {
          fired.reduce5 = true;
          reduceReason = "止损减半（-5%）";
          reduceRatio = 0.5;
        }
      } else if (pnlPct <= -0.03) {
        if (!fired.reduce3) {
          fired.reduce3 = true;
          reduceReason = "止损减30%（-3%）";
          reduceRatio = 0.3;
        }
      } else if (pnlPct >= 0.15) {
        if (!fired.takeAll15) {
          fired.takeAll15 = true;
          sellAll = "止盈清仓（+15%）";
        }
      } else if (pnlPct >= 0.08) {
        if (!fired.reduce8) {
          fired.reduce8 = true;
          reduceReason = "止盈减半（+8%）";
          reduceRatio = 0.5;
        }
      }
      if (sellAll) {
        // ④ 覆盖任何已有减仓意图：同日合并为一次清仓
        pendingExit = { sellAll: true, reduceShares: 0, reason: sellAll };
      } else if (reduceReason) {
        const target = Math.floor((st.open.shares * reduceRatio) / LOT_SIZE) * LOT_SIZE;
        if (pendingExit && !pendingExit.sellAll) {
          // ④ 已有待执行减仓：按当前持仓重算合并目标（以最新档为准，不叠加股数）
          pendingExit = {
            sellAll: false,
            reduceShares: target,
            reason: `${pendingExit.reason} + ${reduceReason}（合并）`,
          };
        } else if (target > 0) {
          pendingExit = { sellAll: false, reduceShares: target, reason: reduceReason };
        } else {
          // ⑤ 减半/减30% 后不足一手：并入一次清仓，避免 0 股交易
          pendingExit = { sellAll: true, reduceShares: 0, reason: `${reduceReason}（不足一手，并入清仓）` };
        }
      }
    }

  // ---- 收盘：产生策略信号（跳到 T+1 开盘执行）----
  // 信号判定器与全市场扫描（scan.ts）共用（createSignalEvaluator），算法不重写
  if (i < data.length - 1) {
    for (const sig of evaluate(i)) {
      if (sig.type === "buy" && !st.open) pendingBuy = sig.reason;
      if (sig.type === "exit" && st.open) pendingExit = { sellAll: true, reduceShares: 0, reason: sig.reason };
    }
  }

    equity.push({ date: row.date, equity: round2(cash + (st.open ? st.open.shares * backtestClose(row) : 0)) });
  }

  // ---- 回合统计（A）：以"买入→全部平仓"的完整回合为单位，部分减仓不计平仓/胜率 ----
  const roundAgg = new Map<number, { invested: number; sold: number; bought: number; soldShares: number }>();
  for (const t of trades) {
    const acc = roundAgg.get(t.round) ?? { invested: 0, sold: 0, bought: 0, soldShares: 0 };
    if (t.action === "buy") {
      acc.invested += t.shares * t.price + t.fee;
      acc.bought += t.shares;
    } else {
      acc.sold += t.shares * t.price - t.fee;
      acc.soldShares += t.shares;
    }
    roundAgg.set(t.round, acc);
  }
  const closedRounds: number[] = [];
  for (const [, acc] of roundAgg) {
    if (acc.bought > 0 && acc.soldShares >= acc.bought) closedRounds.push(acc.sold - acc.invested);
  }
  const wins = closedRounds.filter((p) => p > 0).length;

  const finalEquity = equity[equity.length - 1]?.equity ?? params.initialCapital;
  const firstClose = data[0] ? backtestClose(data[0]) : 0;
  const lastClose = data[data.length - 1] ? backtestClose(data[data.length - 1]!) : 0;

  return {
    strategy: params.strategy,
    initialCapital: params.initialCapital,
    finalEquity,
    totalReturnPercent: round2(((finalEquity - params.initialCapital) / params.initialCapital) * 100),
    maxDrawdownPercent: maxDrawdownPct(equity.map((e) => e.equity)),
    buyHoldReturnPercent: firstClose > 0 ? round2(((lastClose - firstClose) / firstClose) * 100) : 0,
    winRatePercent: closedRounds.length > 0 ? round2((wins / closedRounds.length) * 100) : null,
    closedTrades: closedRounds.length,
    tradeCount: trades.length,
    trades,
    equity,
    startDate: data[0]?.date ?? null,
    endDate: data[data.length - 1]?.date ?? null,
    code,
    instrumentType: isEtf ? "etf" : "stock",
    t0,
    slippageRate,
    limitUpDown,
  };
}
