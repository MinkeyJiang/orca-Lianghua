/**
 * N4 异动监测（批2e，批3a阈值规则化）
 * ================================
 * 基于相邻两次全市场 spot 快照的差值判定三类异动：
 * - 拉升：5 分钟窗口内涨幅 >= 3%（用快照间价格差折算的分钟涨幅判定）；
 * - 放量：量比 >= 2（本次快照成交量 / 上次快照成交量）；
 * - 封板/开板：价格穿越涨跌停价附近（±9.9% 视作涨停线，-9.9% 视作跌停线）。
 *
 * 批3a：阈值从写死常量迁移入 risk_rules（类型=anomaly，规则名
 * anomaly_surge / anomaly_volume / anomaly_limit），阈值可配置，
 * 默认值与批2e完全一致（回归保障）。读取入口 getAnomalyThresholds()：
 * - risk_rules 表可用 → 读表（参数缺失字段回退默认值）；
 * - 表不存在/读取异常 → 回退写死默认值（降级兜底，不崩快照流水线）；
 *   读取结果带 source 字段（"risk_rules" | "default"）便于诊断。
 * 事件仅存内存（环形上限 500 条，仅保留当日）——不建表、不写 SQLite，
 * 单一写入方约束不变。进程重启事件清零，可接受（异动流是瞬时信息）。
 */

import { beijingToday } from "./signals.js";
import type { SpotQuote } from "./akshare.js";
import { listRiskRules, type RiskRuleRow } from "./risk.js";
import { sharedGateway } from "./gateway/sourceGateway.js";

/**
 * T05-C 接线：异动流消费的快照须来自健康源（source-gated）。
 * spot.ts 成功快照才喂入（降级/空快照不喂——既有行为），本模块补网关状态守卫：
 * 熬断冷却期（cooldown）不喂新 tick（避免用旧基线差值制造虚假异动）；
 * 网关不可用（未开库单测）→ 守卫放行（行为兼容）。
 */
function gatewayAllowsIngest(): boolean {
  try {
    const gw = sharedGateway();
    return gw.state("akshare-sidecar:meta") !== "cooldown";
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// 阈值默认值（批2e写死常量；批3a起作为 risk_rules 缺席时的回退默认）
// ---------------------------------------------------------------------------

/** 拉升：5 分钟窗口内涨幅阈值（百分比数值，3 表示 3%）；默认值可被 risk_rules 覆盖 */
export const ANOMALY_SURGE_PCT = 3.0;
/** 拉升：窗口时长（毫秒） */
export const ANOMALY_SURGE_WINDOW_MS = 5 * 60 * 1000;
/** 放量：量比阈值（本次成交量 / 上次成交量） */
export const ANOMALY_VOLUME_RATIO = 2.0;
/** 涨停线判定：涨幅 >= 9.9% 视作触及涨停 */
export const ANOMALY_LIMIT_UP_PCT = 9.9;
/** 跌停线判定：涨幅 <= -9.9% 视作触及跌停 */
export const ANOMALY_LIMIT_DOWN_PCT = -9.9;
/** 事件保留上限（批3a不变：仅内存、当日≤500条；此为容量参数非业务阈值，不入 risk_rules） */
export const ANOMALY_MAX_EVENTS = 500;

export type AnomalyKind = "拉升" | "放量" | "封板" | "开板";

// ---------------------------------------------------------------------------
// 批3a：阈值规则化（risk_rules 表读取 + 降级回退默认值）
// ---------------------------------------------------------------------------

/** 当前生效的异动阈值（detectAnomalies 每次调用时读取，规则变更即时生效） */
export interface AnomalyThresholds {
  surgePct: number;
  windowMs: number;
  volumeRatio: number;
  limitUpPct: number;
  limitDownPct: number;
  /** "risk_rules" = 读表成功；"default" = 表缺席/异常回退写死默认 */
  source: "risk_rules" | "default";
}

/** 从 risk_rules 行提取 anomaly 阈值（缺失字段回退默认值；行结构异常抛错由调用方兜底） */
export function thresholdsFromRiskRows(rows: RiskRuleRow[]): AnomalyThresholds {
  const byName = new Map(rows.map((r) => [r.name, r]));
  const surge = byName.get("anomaly_surge");
  const volume = byName.get("anomaly_volume");
  const limit = byName.get("anomaly_limit");
  const enabledOf = (r?: RiskRuleRow) => (r ? r.enabled : true);
  const num = (r: RiskRuleRow | undefined, key: string, fallback: number): number => {
    const v = r?.params?.[key];
    return typeof v === "number" && Number.isFinite(v) ? v : fallback;
  };
  // 未启用规则的语义：恢复批2e前的「不判定该类异动」？不 —— 批2e行为始终判定，
  // 规则化后 enabled=false 的语义定为「阈值取为 +∞/-∞ 恒不触发」（关掉该类异动）。
  const surgeOn = enabledOf(surge);
  const volumeOn = enabledOf(volume);
  const limitOn = enabledOf(limit);
  return {
    surgePct: surgeOn ? num(surge, "surgePct", ANOMALY_SURGE_PCT) : Number.POSITIVE_INFINITY,
    windowMs: surgeOn ? num(surge, "windowMs", ANOMALY_SURGE_WINDOW_MS) : ANOMALY_SURGE_WINDOW_MS,
    volumeRatio: volumeOn ? num(volume, "volumeRatio", ANOMALY_VOLUME_RATIO) : Number.POSITIVE_INFINITY,
    limitUpPct: limitOn ? num(limit, "upPct", ANOMALY_LIMIT_UP_PCT) : Number.POSITIVE_INFINITY,
    limitDownPct: limitOn ? num(limit, "downPct", ANOMALY_LIMIT_DOWN_PCT) : Number.NEGATIVE_INFINITY,
    source: "risk_rules",
  };
}

/** 默认阈值（risk_rules 缺席时的回退；与批2e写死常量一致） */
export function defaultAnomalyThresholds(): AnomalyThresholds {
  return {
    surgePct: ANOMALY_SURGE_PCT,
    windowMs: ANOMALY_SURGE_WINDOW_MS,
    volumeRatio: ANOMALY_VOLUME_RATIO,
    limitUpPct: ANOMALY_LIMIT_UP_PCT,
    limitDownPct: ANOMALY_LIMIT_DOWN_PCT,
    source: "default",
  };
}

/**
 * 读取当前生效阈值：risk_rules 表可用 → 读表（即时生效）；表缺席/异常 → 默认值。
 * 永不抛出（降级兜底）：任何异常都回退 default。
 */
export function getAnomalyThresholds(): AnomalyThresholds {
  try {
    const rows = listRiskRules();
    if (rows.length === 0) return defaultAnomalyThresholds();
    return thresholdsFromRiskRows(rows);
  } catch (err) {
    console.warn(
      `[anomaly] risk_rules 阈值读取失败，回退默认阈值：${(err as Error).message ?? err}`,
    );
    return defaultAnomalyThresholds();
  }
}

export interface AnomalyEvent {
  /** 事件类型 */
  kind: AnomalyKind;
  /** 规范化代码 */
  code: string;
  /** 事件时间（ISO，取当前快照时间） */
  ts: string;
  /** 事件时价格（可能是两次快照均值语义，直接用当前快照价） */
  price: number | null;
  /** 触发时的 pct_chg（当前快照，%） */
  pctChg: number | null;
  /** 触发详情（人读） */
  detail: string;
}

/** 单只股票相邻快照输入（用于纯函数判定，便于单测） */
export interface SnapshotTick {
  ts: string;
  stocks: SpotQuote[];
}

/** 涨跌停基准价近似：用 昨收 = price / (1 + pct/100) 反推（快照无昨收字段） */
function prevCloseOf(s: SpotQuote): number | null {
  if (s.price == null || s.pct_chg == null || s.pct_chg <= -100) return null;
  return s.price / (1 + s.pct_chg / 100);
}

/**
 * 纯函数：对单只股票做相邻快照差值判定，返回命中的事件（0~多条）。
 * - 拉升：窗口内 (price - prevPrice)/prevPrice*100 >= 3%，且按窗口时长折算
 *   （两次快照间隔超过 5 分钟窗口不判，避免盘后长时间间隔误报）；
 * - 放量：volume/prevVolume >= 2（prevVolume<=0 不判）；
 * - 封板：上次未触板、本次触及涨停线（或跌停线）→ 封板；
 *   上次触及、本次脱离 → 开板。
 */
export function detectAnomalies(prev: SnapshotTick, curr: SnapshotTick, thresholds?: AnomalyThresholds): AnomalyEvent[] {
  const th = thresholds ?? getAnomalyThresholds();
  const events: AnomalyEvent[] = [];
  const prevTs = Date.parse(prev.ts);
  const currTs = Date.parse(curr.ts);
  if (!Number.isFinite(prevTs) || !Number.isFinite(currTs)) return events;
  const gapMs = currTs - prevTs;
  if (gapMs <= 0 || gapMs > th.windowMs) return events; // 逆序/超窗不判

  const prevMap = new Map(prev.stocks.map((s) => [s.code, s]));
  for (const cur of curr.stocks) {
    const before = prevMap.get(cur.code);
    if (!before) continue;

    // 1) 拉升：窗口内价格涨幅
    if (
      cur.price != null &&
      before.price != null &&
      before.price > 0 &&
      cur.price !== before.price
    ) {
      const gain = ((cur.price - before.price) / before.price) * 100;
      if (gain >= th.surgePct) {
        events.push({
          kind: "拉升",
          code: cur.code,
          ts: curr.ts,
          price: cur.price,
          pctChg: cur.pct_chg,
          detail: `${gapMs / 1000 | 0}秒内 +${gain.toFixed(2)}%（${before.price}→${cur.price}）`,
        });
      }
    }

    // 2) 放量：量比
    if (
      cur.volume != null &&
      before.volume != null &&
      before.volume > 0 &&
      cur.volume / before.volume >= th.volumeRatio
    ) {
      events.push({
        kind: "放量",
        code: cur.code,
        ts: curr.ts,
        price: cur.price,
        pctChg: cur.pct_chg,
        detail: `量比 ${cur.volume / before.volume | 0}（${before.volume}→${cur.volume}）`,
      });
    }

    // 3) 封板/开板：涨跌停线穿越（阈值可配，默认 ±9.9% 近似判定）
    const wasUp = before.pct_chg != null && before.pct_chg >= th.limitUpPct;
    const isUp = cur.pct_chg != null && cur.pct_chg >= th.limitUpPct;
    const wasDown = before.pct_chg != null && before.pct_chg <= th.limitDownPct;
    const isDown = cur.pct_chg != null && cur.pct_chg <= th.limitDownPct;
    if (!wasUp && isUp) {
      events.push({
        kind: "封板",
        code: cur.code,
        ts: curr.ts,
        price: cur.price,
        pctChg: cur.pct_chg,
        detail: `触及涨停线（pct ${cur.pct_chg ?? "--"}%）`,
      });
    } else if (wasUp && !isUp) {
      events.push({
        kind: "开板",
        code: cur.code,
        ts: curr.ts,
        price: cur.price,
        pctChg: cur.pct_chg,
        detail: `涨停打开（pct ${cur.pct_chg ?? "--"}%）`,
      });
    }
    if (!wasDown && isDown) {
      events.push({
        kind: "封板",
        code: cur.code,
        ts: curr.ts,
        price: cur.price,
        pctChg: cur.pct_chg,
        detail: `触及跌停线（pct ${cur.pct_chg ?? "--"}%）`,
      });
    } else if (wasDown && !isDown) {
      events.push({
        kind: "开板",
        code: cur.code,
        ts: curr.ts,
        price: cur.price,
        pctChg: cur.pct_chg,
        detail: `跌停打开（pct ${cur.pct_chg ?? "--"}%）`,
      });
    }
  }
  return events;
}

// ---------------------------------------------------------------------------
// 进程内事件流（今日最多 500 条）
// ---------------------------------------------------------------------------

const events: AnomalyEvent[] = [];
/** 上一次快照（用于与下一次差值判定） */
let lastTick: SnapshotTick | null = null;

/** 测试钩子：清空事件流与上一次快照 */
export function _resetAnomaly(): void {
  events.length = 0;
  lastTick = null;
}

/** 测试钩子：注入事件流（verify 用） */
export function _pushAnomalyEvent(ev: AnomalyEvent): void {
  events.push(ev);
  if (events.length > ANOMALY_MAX_EVENTS) events.splice(0, events.length - ANOMALY_MAX_EVENTS);
}

/**
 * 喂入一次新快照：与上一次快照做差值判定，事件并入事件流。
 * 第一次喂入只记录基线不产生事件。返回本次新增事件。
 */
export function ingestSpotSnapshot(tick: SnapshotTick): AnomalyEvent[] {
  const added: AnomalyEvent[] = [];
  // T05-C：熔断冷却期不喂新 tick（守卫放行条件见 gatewayAllowsIngest 注释）
  if (lastTick && !gatewayAllowsIngest()) {
    return added;
  }
  if (lastTick) {
    for (const ev of detectAnomalies(lastTick, tick)) {
      added.push(ev);
    }
  }
  lastTick = { ts: tick.ts, stocks: tick.stocks };
  for (const ev of added) events.push(ev);
  if (events.length > ANOMALY_MAX_EVENTS) events.splice(0, events.length - ANOMALY_MAX_EVENTS);
  return added;
}

/**
 * GET /api/anomaly?date= 的 handler 逻辑：返回当日事件（新的在前）。
 * date 必须是北京时间今天（异动流只保留当日，历史不存）；其它日期返回空列表
 * 而非报错（事件流本来就只有当日）。
 */
export function listAnomalies(date?: string): { date: string; count: number; events: AnomalyEvent[] } {
  const today = beijingToday();
  const rows = date && date !== today ? [] : [...events].reverse();
  return { date: date || today, count: rows.length, events: rows };
}
