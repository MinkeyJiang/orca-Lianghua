import type { KlineRow } from "../shared/types.js";

export type BacktestStrategy = "ma_cross" | "breakout";

export interface BacktestParams {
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
  /** 卖出印花税率，默认 0.0005；ETF 传 0 */
  stampTaxRate?: number;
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
}

interface OpenState {
  shares: number;
  avgCost: number;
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

function buyFee(amount: number, p: Required<Pick<BacktestParams, "feeRate" | "minFee">>): number {
  return Math.max(amount * p.feeRate, p.minFee);
}

function sellFee(amount: number, p: Required<Pick<BacktestParams, "feeRate" | "minFee" | "stampTaxRate">>): number {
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
 * 事件驱动的简化回测：
 * - 信号在 T 日收盘判定，T+1 开盘成交（避免未来函数）
 * - 止损/止盈阶梯在每日收盘检查，次日开盘执行
 * - 只做单票单仓位；有持仓时忽略新的买入信号
 * - 整数手（100 股/份）撮合
 */
export function runBacktest(rows: KlineRow[], params: BacktestParams): BacktestResult {
  if (rows.length < 5) throw new Error("K线数据不足（至少 5 根）");
  const data = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const closes = data.map((r) => r.close);
  const positionPct = Math.min(Math.max(params.positionPct ?? 0.5, 0.05), 1);
  const fast = params.fast ?? 5;
  const slow = params.slow ?? 20;
  const lookback = params.lookback ?? 20;
  const feeRate = params.feeRate ?? 0.0003;
  const minFee = params.minFee ?? 5;
  const stampTaxRate = params.stampTaxRate ?? 0.0005;

  let cash = params.initialCapital;
  // 用对象属性而不是裸变量：闭包内的赋值不会被 TS 控制流跟踪
  const st: { open: OpenState | null } = { open: null };
  const trades: BacktestTrade[] = [];
  const equity: EquityPoint[] = [];

  /** 待执行动作（T 收盘产生 → T+1 开盘执行） */
  let pendingBuy: string | null = null;
  let pendingSellAll: string | null = null;
  let pendingReduceShares: { shares: number; reason: string } | null = null;

  const doBuy = (i: number, reason: string) => {
    const r = data[i];
    if (!r) return;
    const price = r.open;
    if (!Number.isFinite(price) || price <= 0) return;
    const cur = st.open;
    const totalEquity = cash + (cur ? cur.shares * price : 0);
    const budget = totalEquity * positionPct;
    let shares = Math.floor(budget / price / 100) * 100;
    while (shares > 0 && shares * price > cash) shares -= 100;
    if (shares <= 0) return;
    const amount = shares * price;
    const fee = buyFee(amount, { feeRate, minFee });
    if (amount + fee > cash) return;
    cash -= amount + fee;
    st.open = cur
      ? {
          shares: cur.shares + shares,
          avgCost: (cur.avgCost * cur.shares + amount) / (cur.shares + shares),
        }
      : { shares, avgCost: amount / shares };
    trades.push({ date: r.date, action: "buy", shares, price: round2(price), fee: round2(fee), reason });
  };

  const doSell = (i: number, sharesToSell: number, reason: string) => {
    const r = data[i];
    if (!r) return;
    const cur = st.open;
    if (!cur || sharesToSell <= 0) return;
    const shares = Math.min(sharesToSell, cur.shares);
    const price = r.open;
    if (!Number.isFinite(price) || price <= 0) return;
    const amount = shares * price;
    const fee = sellFee(amount, { feeRate, minFee, stampTaxRate });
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
    });
    if (cur.shares === 0) st.open = null;
  };

  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    if (!row) break;
    // ---- 开盘：执行昨日产生的待执行动作 ----
    if (st.open && pendingReduceShares) {
      doSell(i, pendingReduceShares.shares, pendingReduceShares.reason);
      pendingReduceShares = null;
    }
    if (st.open && pendingSellAll) {
      doSell(i, st.open.shares, pendingSellAll);
      pendingSellAll = null;
    }
    if (!st.open && pendingBuy) {
      doBuy(i, pendingBuy);
      pendingBuy = null;
    }

    // ---- 收盘：检查止盈止损阶梯 ----
    if (st.open) {
      const pnlPct = (row.close - st.open.avgCost) / st.open.avgCost;
      if (pnlPct <= -0.08) {
        pendingSellAll = "止损清仓（-8%）";
      } else if (pnlPct <= -0.05) {
        pendingReduceShares = { shares: Math.floor((st.open.shares * 0.5) / 100) * 100, reason: "止损减半（-5%）" };
      } else if (pnlPct <= -0.03) {
        pendingReduceShares = { shares: Math.floor((st.open.shares * 0.3) / 100) * 100, reason: "止损减30%（-3%）" };
      } else if (pnlPct >= 0.15) {
        pendingSellAll = "止盈清仓（+15%）";
      } else if (pnlPct >= 0.08) {
        pendingReduceShares = { shares: Math.floor((st.open.shares * 0.5) / 100) * 100, reason: "止盈减半（+8%）" };
      }
    }

    // ---- 收盘：产生策略信号（跳到 T+1 开盘执行） ----
    if (i < data.length - 1) {
      const j = i; // 信号基于当日收盘
      if (params.strategy === "ma_cross") {
        const f1 = sma(closes, fast, j);
        const s1 = sma(closes, slow, j);
        const f0 = j > 0 ? sma(closes, fast, j - 1) : null;
        const s0 = j > 0 ? sma(closes, slow, j - 1) : null;
        if (f1 != null && s1 != null && f0 != null && s0 != null) {
          const crossUp = f0 <= s0 && f1 > s1;
          const crossDown = f0 >= s0 && f1 < s1;
          if (crossUp && !st.open) pendingBuy = `均线金叉（MA${fast} 上穿 MA${slow}）`;
          if (crossDown && st.open) pendingSellAll = `均线死叉（MA${fast} 下穿 MA${slow}）`;
        }
      } else {
        // breakout：突破前 lookback 日最高价买入；跌破 MA(slow) 清仓
        if (j >= lookback) {
          let hh = -Infinity;
          for (let k = j - lookback; k < j; k++) hh = Math.max(hh, data[k]?.high ?? hh);
          const maExit = sma(closes, slow, j);
          if (!st.open && row.close > hh) pendingBuy = `突破${lookback}日新高`;
          if (st.open && maExit != null && row.close < maExit) pendingSellAll = `跌破 MA${slow}`;
        }
      }
    }

    equity.push({ date: row.date, equity: round2(cash + (st.open ? st.open.shares * row.close : 0)) });
  }

  const finalEquity = equity[equity.length - 1]?.equity ?? params.initialCapital;
  const sells = trades.filter((t) => t.action === "sell" && t.realizedPnl != null);
  const wins = sells.filter((t) => (t.realizedPnl ?? 0) > 0).length;
  const firstClose = data[0]?.close ?? 0;
  const lastClose = data[data.length - 1]?.close ?? 0;

  return {
    strategy: params.strategy,
    initialCapital: params.initialCapital,
    finalEquity,
    totalReturnPercent: round2(((finalEquity - params.initialCapital) / params.initialCapital) * 100),
    maxDrawdownPercent: maxDrawdownPct(equity.map((e) => e.equity)),
    buyHoldReturnPercent: firstClose > 0 ? round2(((lastClose - firstClose) / firstClose) * 100) : 0,
    winRatePercent: sells.length > 0 ? round2((wins / sells.length) * 100) : null,
    closedTrades: sells.length,
    tradeCount: trades.length,
    trades,
    equity,
    startDate: data[0]?.date ?? null,
    endDate: data[data.length - 1]?.date ?? null,
  };
}
