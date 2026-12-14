/**
 * 交易纪律规则引擎（自 2026-08 实盘教训固化而来）。
 *
 * 阶梯语义：pnlPercent 触发"已越过"的最严重一档，
 * 例如 -6% 落在 (-8, -5]，建议"减仓50%"；-2% 不触发任何止损档。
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

/**
 * 禁买板块：创业板(30xxxx 深市)、科创板(68xxxx 沪市)个股。
 * ETF 不受限（沪市 5xxxxx / 深市 15xxxx 开头）。
 */
export function isForbiddenBoard(code: string): boolean {
  const c = code.toUpperCase();
  const m = /^(SH|SZ)(\d{6})$/.exec(c);
  if (!m?.[1] || !m[2]) return false;
  const market = m[1];
  const digits = m[2];
  const isEtf = market === "SH" ? digits.startsWith("5") : digits.startsWith("15");
  if (isEtf) return false;
  if (market === "SH") return digits.startsWith("68");
  return digits.startsWith("30");
}

/** T+1：买入当日（buyDate === today）不可卖出。 */
export function isT1Locked(buyDate: string | null, today: string): boolean {
  return buyDate != null && buyDate === today;
}

export function isIntegerLots(quantity: number): boolean {
  return Number.isFinite(quantity) && quantity > 0 && quantity % LOT_SIZE === 0;
}

/** 整数手/T+1 纪律仅适用于 A股/ETF（SH/SZ）；港股每手股数不定，美股无手数概念。 */
export function isAShareCode(code: string): boolean {
  return /^(SH|SZ)\d{6}$/.test(code.toUpperCase());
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

  if (isAShareCode(ctx.code) && !isIntegerLots(ctx.quantity)) {
    signals.push({
      rule: "整数手",
      message: `持仓数量 ${ctx.quantity} 不是 ${LOT_SIZE} 的整数倍`,
      action: "hold",
      severity: "warn",
    });
  }

  if (isAShareCode(ctx.code) && isT1Locked(ctx.buyDate, ctx.today)) {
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
      message: `${ctx.code} 属于创业板/科创板，按纪律不可买入（ETF 不受限）`,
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
