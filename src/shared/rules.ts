/**
 * 交易纪律规则引擎（自 2026-08 实盘教训固化而来）。
 *
 * 阶梯语义：pnlPercent 触发"已越过"的最严重一档，
 * 例如 -6% 落在 (-8, -5]，建议"减仓50%"；-2% 不触发任何止损档。
 *
 * 范围：阶梯 / 整数手 / T+1 规则仅对 A 股品种生效（2026-12 起 boss 只操作 A 股，
 * 港美股仅行情参考不持仓）；北交所（83/87/92 开头，代码前缀 BJ）按纪律禁买。
 */

export type SignalSeverity = "info" | "warn" | "danger";

export interface RuleSignal {
  rule: string;
  message: string;
  action: "hold" | "reduce30" | "reduce50" | "clear";
  severity: SignalSeverity;
}

export interface PositionRiskContext {
  /** 已乘100的百分数，如 -6.5 表示浮亏 6.5% */
  pnlPercent: number | null;
  /** 该持仓占总市值的百分比，如 43 表示 43% */
  weightPercent: number | null;
  /** 数量（必须为整数手 = 100 的整数倍，A 股/ETF） */
  quantity: number;
  /** 买入日期 YYYY-MM-DD，用于 T+1 判定 */
  buyDate: string | null;
  /** 规范化代码，如 SH600519 / SZ159915 / HK00700 */
  code: string;
  /** 今天日期 YYYY-MM-DD（由调用方注入，便于测试） */
  today: string;
}

export const STOP_LOSS_LADDER = [
  { pct: -8, action: "clear", label: "清仓" },
  { pct: -5, action: "reduce50", label: "减仓50%" },
  { pct: -3, action: "reduce30", label: "减仓30%" },
] as const;

export const TAKE_PROFIT_LADDER = [
  { pct: 15, action: "clear", label: "止盈清仓" },
  { pct: 8, action: "reduce50", label: "止盈减半" },
] as const;

/** 单票最大仓位百分比（超过仅告警，不强制） */
export const SINGLE_POSITION_MAX_PCT = 50;
/** 建议最低现金比例（此处仅作规则说明，不参与单票计算） */
export const CASH_MIN_PCT = 20;
/** A股/ETF 一手股数 */
export const LOT_SIZE = 100;

/** A股非 ETF 买入的每笔最小股数（200 股起，超出部分须为 100 的整数倍）。 */
export const STOCK_BUY_MIN = 200;

/**
 * 沪深交易所 T+0 交易品种（债券/货币/黄金/跨境 ETF，逐品种核对，截至 2026-12）：
 * - 沪市债券 ETF：511 开头的国债/地方债/金融债 ETF（如 511010 国债 ETF、511260 十年国债）
 * - 沪市货币 ETF：511990 华宝添益、511880 银华日利、511660 建信添益
 * - 沪市黄金 ETF：518880 黄金 ETF、518800 黄金基金
 * - 深市跨境 ETF：159 与 513 开头以外的跨境品种不在本表；深市 159 系列为 QDII 跨境
 *   （159920 恒生、159941 纳指、159509 纳指科技等），当日可回转交易
 * - 沪市跨境 ETF：513 开头的 QDII（513100 纳指、513500 标普、513030 德国等）
 * 注意：T+0 仅对上述品种本身成立，不含 510 系（如 510300/510500 沪深 300）与股票。
 */
export const T0_WHITELIST: ReadonlySet<string> = new Set([
  // 沪市债券/货币类（511）
  "SH511010", "SH511020", "SH511030", "SH511050", "SH511060", "SH511070", "SH511080",
  "SH511090", "SH511100", "SH511160", "SH511170", "SH511180", "SH511230", "SH511260",
  "SH511270", "SH511280", "SH511290", "SH511330", "SH511360", "SH511380", "SH511390",
  "SH511520", "SH511530", "SH511560", "SH511580", "SH511590", "SH511620", "SH511630",
  "SH511650", "SH511660", "SH511680", "SH511690", "SH511760", "SH511770", "SH511780",
  "SH511790", "SH511800", "SH511810", "SH511820", "SH511830", "SH511880", "SH511890",
  "SH511900", "SH511910", "SH511930", "SH511950", "SH511960", "SH511970", "SH511990",
  // 沪市黄金类（518）
  "SH518680", "SH518800", "SH518880", "SH518900",
  // 沪市跨境 QDII（513）
  "SH513010", "SH513020", "SH513030", "SH513050", "SH513060", "SH513080", "SH513090",
  "SH513100", "SH513110", "SH513120", "SH513130", "SH513150", "SH513180", "SH513190",
  "SH513200", "SH513210", "SH513220", "SH513230", "SH513250", "SH513260", "SH513270",
  "SH513280", "SH513290", "SH513300", "SH513310", "SH513330", "SH513340", "SH513350",
  "SH513360", "SH513380", "SH513390", "SH513400", "SH513410", "SH513420", "SH513430",
  "SH513440", "SH513450", "SH513460", "SH513470", "SH513480", "SH513490", "SH513500",
  "SH513510", "SH513520", "SH513530", "SH513550", "SH513560", "SH513570", "SH513580",
  "SH513590", "SH513600", "SH513610", "SH513620", "SH513630", "SH513650", "SH513660",
  "SH513670", "SH513680", "SH513690", "SH513700", "SH513710", "SH513720", "SH513730",
  "SH513750", "SH513760", "SH513770", "SH513780", "SH513790", "SH513800", "SH513810",
  "SH513820", "SH513830", "SH513850", "SH513870", "SH513880", "SH513890", "SH513900",
  "SH513910", "SH513920", "SH513930", "SH513950", "SH513970", "SH513980", "SH513990",
  // 深市跨境 QDII（159 系列，T+0）
  "SZ159632", "SZ159659", "SZ159660", "SZ159661", "SZ159662", "SZ159663", "SZ159680",
  "SZ159682", "SZ159683", "SZ159687", "SZ159688", "SZ159689", "SZ159691", "SZ159692",
  "SZ159693", "SZ159696", "SZ159697", "SZ159740", "SZ159755", "SZ159767", "SZ159781",
  "SZ159792", "SZ159819", "SZ159820", "SZ159822", "SZ159825", "SZ159826", "SZ159831",
  "SZ159841", "SZ159842", "SZ159845", "SZ159847", "SZ159850", "SZ159852", "SZ159856",
  "SZ159859", "SZ159863", "SZ159866", "SZ159869", "SZ159870", "SZ159871", "SZ159872",
  "SZ159873", "SZ159875", "SZ159877", "SZ159878", "SZ159879", "SZ159880", "SZ159881",
  "SZ159882", "SZ159883", "SZ159884", "SZ159885", "SZ159886", "SZ159887", "SZ159888",
  "SZ159889", "SZ159890", "SZ159891", "SZ159892", "SZ159893", "SZ159895", "SZ159896",
  "SZ159897", "SZ159898", "SZ159899", "SZ159920", "SZ159930", "SZ159931", "SZ159932",
  "SZ159934", "SZ159935", "SZ159936", "SZ159938", "SZ159939", "SZ159940", "SZ159941",
  "SZ159942", "SZ159945", "SZ159946", "SZ159947", "SZ159948", "SZ159949", "SZ159950",
  "SZ159951", "SZ159952", "SZ159953", "SZ159954", "SZ159955", "SZ159956", "SZ159957",
  "SZ159958", "SZ159959", "SZ159960", "SZ159962", "SZ159966", "SZ159967", "SZ159968",
  "SZ159969", "SZ159970", "SZ159971", "SZ159972", "SZ159973", "SZ159975", "SZ159977",
  "SZ159979", "SZ159980", "SZ159981", "SZ159982", "SZ159983", "SZ159984", "SZ159985",
  "SZ159986", "SZ159987", "SZ159988", "SZ159989", "SZ159990", "SZ159991", "SZ159992",
  "SZ159993", "SZ159994", "SZ159996", "SZ159997", "SZ159998", "SZ159999",
]);

/** 判断某 A 股市场代码是否为 T+0 品种（债券/货币/黄金/跨境 ETF）。 */
export function isT0Instrument(code: string): boolean {
  return T0_WHITELIST.has(code.toUpperCase());
}

/**
 * W3 池（S2 统一撮合池，批0）：14 只全部按 T+1 执行——与 execution-v1 的 T+1 口径一致。
 * PM 复检（msg_1e9a63801427 P1）：SZ159995 曾在本白名单判 T+0，与 W3 池/execution-v1 冲突，
 * 已移除（宽基/行业 ETF 不属 T+0 回转品种）；同标的不得在两条路径判成不同交易制度。
 */
export const W3_POOL_T_PLUS_1: ReadonlySet<string> = new Set([
  "SH510300", "SH510050", "SH510310", "SZ159901", "SZ159919", "SZ159922", "SH512690",
  "SH512800", "SH512480", "SH512170", "SH512760", "SZ159995", "SH512000", "SZ159928",
]);

const A_SHARE_PREFIX_RE = /^(?:S[HZ]|BJ)/;

/**
 * 禁买板块（按纪律）：创业板（30，深）、科创板（68，沪）、北交所（83/87/92 开头，BJ 前缀）。
 * 场内 ETF 不受限（沪 5xxxxx / 深 15xxxx）。
 */
export function isForbiddenBoard(code: string): boolean {
  const c = code.toUpperCase();
  const m = /^([A-Z]{2})(\d{6})$/.exec(c);
  if (!m?.[1] || !m[2]) return false;
  const market = m[1];
  const digits = m[2];
  const isEtf = market === "SH" ? digits.startsWith("5") : digits.startsWith("15");
  if (isEtf) return false;
  if (market === "BJ") {
    // 北交所个股代码以 83/87/92 开头（920 新段同属北交所）
    return /^(83|87|92)/.test(digits);
  }
  if (market === "SH") return digits.startsWith("68");
  if (market === "SZ") return digits.startsWith("30");
  return false;
}

/** T+1：买入当日（buyDate === today）不可卖出；T+0 品种（债券/货币/黄金/跨境 ETF）当日可回转。 */
export function isT1Locked(buyDate: string | null, today: string, code?: string): boolean {
  if (buyDate == null || buyDate !== today) return false;
  if (code != null && isT0Instrument(code)) return false;
  return true;
}

export function isIntegerLots(quantity: number): boolean {
  return Number.isFinite(quantity) && quantity > 0 && quantity % LOT_SIZE === 0;
}

/** 整数手/T+1 纪律仅适用于 A 股品种（SH/SZ ETF 与股票；北交所 BJ 前缀同样适用）；港股每手股数不定，美股无手数概念。 */
export function isAShareCode(code: string): boolean {
  return A_SHARE_PREFIX_RE.test(code.toUpperCase());
}

/**
 * 对单条持仓做全量规则体检，返回建议信号列表。
 * 无任何触发时返回一条 severity=info 的 hold 信号。
 */
export function evaluatePosition(ctx: PositionRiskContext): RuleSignal[] {
  const signals: RuleSignal[] = [];
  const pnl = ctx.pnlPercent;

  // 止损阶梯：取已越过（pnl <= pct）的最严重档
  if (pnl != null) {
    const stopHit = STOP_LOSS_LADDER.find((l) => pnl <= l.pct);
    const tpHit = TAKE_PROFIT_LADDER.find((l) => pnl >= l.pct);
    // 阶梯纪律仅对 A 股品种生效
    if (isAShareCode(ctx.code)) {
      if (stopHit) {
        signals.push({
          rule: `止损阶梯 -${Math.abs(stopHit.pct)}%`,
          message: `浮亏 ${pnl.toFixed(2)}%，触发止损：${stopHit.label}`,
          action: stopHit.action,
          severity: stopHit.action === "clear" ? "danger" : "warn",
        });
      } else if (tpHit) {
        signals.push({
          rule: `止盈阶梯 +${tpHit.pct}%`,
          message: `浮盈 ${pnl.toFixed(2)}%，触发止盈：${tpHit.label}`,
          action: tpHit.action,
          severity: tpHit.action === "clear" ? "warn" : "info",
        });
      }
    }
  }

  if (
    ctx.weightPercent != null &&
    ctx.weightPercent > SINGLE_POSITION_MAX_PCT
  ) {
    signals.push({
      rule: `单票仓位 ≤ ${SINGLE_POSITION_MAX_PCT}%`,
      message: `当前仓位 ${ctx.weightPercent.toFixed(1)}%，超过建议上限，注意集中度风险`,
      action: "hold",
      severity: "warn",
    });
  }

  // 阶梯与手数纪律仅对 A 股品种生效（港美股不持仓，仅行情参考）
  if (isAShareCode(ctx.code) && !isIntegerLots(ctx.quantity)) {
    signals.push({
      rule: "整数手",
      message: `持仓数量 ${ctx.quantity} 不是 ${LOT_SIZE} 的整数倍`,
      action: "hold",
      severity: "warn",
    });
  }

  if (isAShareCode(ctx.code) && isT1Locked(ctx.buyDate, ctx.today, ctx.code)) {
    signals.push({
      rule: "T+1",
      message: "今日买入，次日才能卖出（T+1 锁定）",
      action: "hold",
      severity: "info",
    });
  }

  if (isForbiddenBoard(ctx.code)) {
    signals.push({
      rule: "禁买板块",
      message: `${ctx.code} 属于创业板/科创板/北交所，按纪律不可买入（场内 ETF 不受限）`,
      action: "hold",
      severity: "danger",
    });
  }

  if (signals.length === 0) {
    signals.push({
      rule: "纪律",
      message: "未触发任何风控阈值，继续持有",
      action: "hold",
      severity: "info",
    });
  }

  return signals;
}
