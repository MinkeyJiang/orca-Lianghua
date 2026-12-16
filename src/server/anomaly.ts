/**
 * N4 异动监测（批2e）
 * ================================
 * 基于相邻两次全市场 spot 快照的差值判定三类异动：
 * - 拉升：5 分钟窗口内涨幅 >= 3%（用快照间价格差折算的分钟涨幅判定）；
 * - 放量：量比 >= 2（本次快照成交量 / 上次快照成交量）；
 * - 封板/开板：价格穿越涨跌停价附近（±9.9% 视作涨停线，-9.9% 视作跌停线）。
 *
 * 阈值常量本批写死（阶段 3a 再规则化/配置化）。
 * 事件仅存内存（环形上限 500 条，仅保留当日）——不建表、不写 SQLite，
 * 单一写入方约束不变。进程重启事件清零，可接受（异动流是瞬时信息）。
 */

import { beijingToday } from "./signals.js";
import type { SpotQuote } from "./akshare.js";

// ---------------------------------------------------------------------------
// 阈值常量（阶段 3a 规则化前写死）
// ---------------------------------------------------------------------------

/** 拉升：5 分钟窗口内涨幅阈值（百分比数值，3 表示 3%） */
export const ANOMALY_SURGE_PCT = 3.0;
/** 拉升：窗口时长（毫秒） */
export const ANOMALY_SURGE_WINDOW_MS = 5 * 60 * 1000;
/** 放量：量比阈值（本次成交量 / 上次成交量） */
export const ANOMALY_VOLUME_RATIO = 2.0;
/** 涨停线判定：涨幅 >= 9.9% 视作触及涨停 */
export const ANOMALY_LIMIT_UP_PCT = 9.9;
/** 跌停线判定：涨幅 <= -9.9% 视作触及跌停 */
export const ANOMALY_LIMIT_DOWN_PCT = -9.9;
/** 事件保留上限 */
export const ANOMALY_MAX_EVENTS = 500;

export type AnomalyKind = "拉升" | "放量" | "封板" | "开板";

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
export function detectAnomalies(prev: SnapshotTick, curr: SnapshotTick): AnomalyEvent[] {
  const events: AnomalyEvent[] = [];
  const prevTs = Date.parse(prev.ts);
  const currTs = Date.parse(curr.ts);
  if (!Number.isFinite(prevTs) || !Number.isFinite(currTs)) return events;
  const gapMs = currTs - prevTs;
  if (gapMs <= 0 || gapMs > ANOMALY_SURGE_WINDOW_MS) return events; // 逆序/超窗不判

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
      if (gain >= ANOMALY_SURGE_PCT) {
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
      cur.volume / before.volume >= ANOMALY_VOLUME_RATIO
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

    // 3) 封板/开板：涨跌停线穿越（用 pct_chg 相对 ±9.9% 近似判定）
    const wasUp = before.pct_chg != null && before.pct_chg >= ANOMALY_LIMIT_UP_PCT;
    const isUp = cur.pct_chg != null && cur.pct_chg >= ANOMALY_LIMIT_UP_PCT;
    const wasDown = before.pct_chg != null && before.pct_chg <= ANOMALY_LIMIT_DOWN_PCT;
    const isDown = cur.pct_chg != null && cur.pct_chg <= ANOMALY_LIMIT_DOWN_PCT;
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
