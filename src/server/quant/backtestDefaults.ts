/**
 * 量化回测口径与费率常量（Q1 定稿，contract-v1 附册）
 * ================================
 * 文档唯一来源：docs/contracts/backtest-defaults.md。
 * 本批（Q1）只落常量 + 文档 + 单测；回测引擎接线排 Q3。
 * Q3 接线时引擎必须 import 本文件取默认值，不得另写一份（契约单测锁值）。
 *
 * 红线（不可被用户传参覆盖）：T+1 强制 / 未来函数 0 容忍 / 数据不虚造。
 */

// ---------------------------------------------------------------------------
// 资金与费率
// ---------------------------------------------------------------------------

/** 回测初始资金（元） */
export const INITIAL_CAPITAL = 10000;

/** 股票单边佣金率（万 2.5） */
export const STOCK_COMMISSION_RATE = 0.00025;
/** 股票单笔最低佣金（元） */
export const STOCK_MIN_COMMISSION = 5;
/** 卖出印花税率（万 5；仅 A 股股票卖出收取，ETF 恒为 0） */
export const STAMP_TAX_RATE = 0.0005;
/** ETF 费率（免佣金、免印花税） */
export const ETF_FEE_RATE = 0;
/** 单边滑点 0.2%（买贵/卖便宜各 0.2%） */
export const SLIPPAGE_RATE = 0.002;

// ---------------------------------------------------------------------------
// 交易制度
// ---------------------------------------------------------------------------

/** T+1 强制：买入当日不可卖出（T0_WHITELIST 白名单品种除外） */
export const ENFORCE_T1 = true;

/** 整手股数（A 股/ETF 一手） */
export const LOT_SIZE = 100;
/** A 股非 ETF 首笔买入最小股数（存量口径保留） */
export const STOCK_BUY_MIN = 200;

// ---------------------------------------------------------------------------
// 仓位与频率
// ---------------------------------------------------------------------------

/** 默认单票仓位上限（25%）——新买入使用的权益比例 */
export const SINGLE_POSITION_PCT = 0.25;
/** 对比档单票仓位（50%）——参数化供对照回测 */
export const SINGLE_POSITION_PCT_COMPARE = 0.5;
/**
 * 整手成仓权益校验开关（QA N1d 补落，Q3 引擎接线用）：
 * true = 买入前校验「可用资金 ≥ 最小成仓（1 手 ETF / 200 股起股票）所需权益」，
 * 校验不过 = 信号丢弃并记录（契约 docs/contracts/backtest-defaults.md §2）；
 * 本批仅落常量与单测，引擎接线排 Q3（Q3 接线时消费此开关）。
 */
export const MIN_LOT_EQUITY_CHECK = true;
/** 月交易次数上限（可配置：Q3 接线映射 risk_rules max_monthly_trades.params.limit）。
 *  计数口径（首席官复核补充，风控表 R2.4）：按「买入回合」计，非买卖总笔数——
 *  risk_rules 的 max_monthly_trades（limit=20）是买卖总笔数口径，两口径并行时取更严。 */
export const MAX_MONTHLY_TRADES = 8;

// ---------------------------------------------------------------------------
// 价格口径
// ---------------------------------------------------------------------------

/** 全链路前复权口径（回测信号与成交统一 qfq） */
export const DEFAULT_ADJUST = "qfq" as const;
/** 未来函数容忍度：0（信号 T 日收盘判定、T+1 开盘成交，绝不前视） */
export const LOOKAHEAD_TOLERANCE = 0;

/** 默认口径总览（文档表的结构化镜像，供单测快照锁与 Q3 引擎取用） */
export const BACKTEST_DEFAULTS = {
  initialCapital: INITIAL_CAPITAL,
  stockCommissionRate: STOCK_COMMISSION_RATE,
  stockMinCommission: STOCK_MIN_COMMISSION,
  stampTaxRate: STAMP_TAX_RATE,
  etfFeeRate: ETF_FEE_RATE,
  slippageRate: SLIPPAGE_RATE,
  enforceT1: ENFORCE_T1,
  lotSize: LOT_SIZE,
  stockBuyMin: STOCK_BUY_MIN,
  singlePositionPct: SINGLE_POSITION_PCT,
  singlePositionPctCompare: SINGLE_POSITION_PCT_COMPARE,
  maxMonthlyTrades: MAX_MONTHLY_TRADES,
  defaultAdjust: DEFAULT_ADJUST,
  lookaheadTolerance: LOOKAHEAD_TOLERANCE,
  minLotEquityCheck: MIN_LOT_EQUITY_CHECK,
} as const;
