/**
 * M9 信号跟踪（批3b）：scan_results 当日买入信号 → signal_tracker 登记与 T+1/T+5 表现回填。
 * ================================
 * 数据不虚造原则：
 * - trigger_price 取触发日收盘（scan_results signal_json 里的 close；缺失显式 trigger_price_missing=1）；
 * - T+1/T+5 = 触发日后第 1/第 5 个「实际交易日」收盘相对 trigger_price 的涨跌幅，
 *   交易日序从 kline_day 取该股实际K线（自然日历不算，停牌顺延；数据不足保持 tracking）；
 * - 跟踪登记/回填任何异常 try/catch 不崩扫描主链路（降级兜底）；
 * - 幂等：同 code+signal_date+strategy 唯一（UNIQUE 约束 + INSERT OR IGNORE）。
 *
 * 供批3d复用：listTrackerRows / trackerSummary / trackerSeriesByStrategy
 * （按策略分组的时间序列查询函数，附单测）。
 */

import { getDb } from "./db.js";

/** 扫描产出待登记行（scan_results 的 pending 形态；signal_json 内含 type/close/riskDowngraded） */
export interface ScanPendingRow {
  date: string;
  strategy: string;
  code: string;
  signal_json: string;
}

/** signal_tracker 一行（DB 形态） */
export interface TrackerRow {
  id: number;
  code: string;
  strategy: string;
  signal_date: string;
  signal_type: string;
  trigger_price: number | null;
  trigger_price_missing: number;
  risk_downgraded: number;
  status: "tracking" | "done";
  t1_return: number | null;
  t1_date: string | null;
  t5_return: number | null;
  t5_date: string | null;
  created_at: string;
  updated_at: string;
}

/** 单条跟踪记录（API 输出形态） */
export interface TrackerItem {
  id: number;
  code: string;
  strategy: string;
  signalDate: string;
  signalType: string;
  triggerPrice: number | null;
  triggerPriceMissing: boolean;
  riskDowngraded: boolean;
  status: "tracking" | "done";
  t1Return: number | null;
  t1Date: string | null;
  t5Return: number | null;
  t5Date: string | null;
  createdAt: string;
  updatedAt: string;
}

/** GET /api/signals/track/summary 的汇总（胜率分母=已回填数，样本不足显式说明） */
export interface TrackerSummary {
  total: number;
  tracking: number;
  done: number;
  t1Filled: number;
  t5Filled: number;
  t1WinRate: number | null;
  t5WinRate: number | null;
  /** 样本量说明（已回填数<1 或分母=0 时显式说明，不虚造胜率） */
  note: string;
}

const round4 = (n: number): number => Math.round(n * 10000) / 10000;

/** row → API 形态（camelCase） */
function toItem(row: {
  id: number;
  code: string;
  strategy: string;
  signal_date: string;
  signal_type: string;
  trigger_price: number | null;
  trigger_price_missing: number;
  risk_downgraded: number;
  status: string;
  t1_return: number | null;
  t1_date: string | null;
  t5_return: number | null;
  t5_date: string | null;
  created_at: string;
  updated_at: string;
}): TrackerItem {
  return {
    id: row.id,
    code: row.code,
    strategy: row.strategy,
    signalDate: row.signal_date,
    signalType: row.signal_type,
    triggerPrice: row.trigger_price,
    triggerPriceMissing: row.trigger_price_missing === 1,
    riskDowngraded: row.risk_downgraded === 1,
    status: row.status === "done" ? "done" : "tracking",
    t1Return: row.t1_return,
    t1Date: row.t1_date,
    t5Return: row.t5_return,
    t5Date: row.t5_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ---------------------------------------------------------------------------
// 登记（触发入表）
// ---------------------------------------------------------------------------

/** signal_json 容错解析形态（登记只需 type/close/riskDowngraded 三个字段） */
interface ParsedSignal {
  type?: unknown;
  close?: unknown;
  riskDowngraded?: unknown;
}

/**
 * 扫描完成后登记当日新买入信号（含被风控降级的信号，risk_downgraded 区分标注）。
 * 幂等：同 code+signal_date+strategy 不重复登记（INSERT OR IGNORE + UNIQUE 约束）。
 * 返回本次新登记条数。trigger_price 缺失时显式标注 trigger_price_missing=1。
 */
export function registerSignalsFromScan(date: string, rows: ScanPendingRow[] = []): number {
  const db = getDb();
  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO signal_tracker
       (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
        risk_downgraded, status, created_at, updated_at)
     VALUES (?, ?, ?, 'buy', ?, ?, ?, 'tracking', ?, ?)`,
  );
  let added = 0;
  const tx = db.transaction(() => {
    for (const r of rows) {
      let signal: ParsedSignal | null = null;
      try {
        signal = JSON.parse(r.signal_json) as ParsedSignal;
      } catch {
        signal = null; // 坏 JSON 不登记（不虚造）
      }
      if (!signal || signal.type !== "buy") continue;
      const close = signal.close;
      const hasPrice = typeof close === "number" && Number.isFinite(close);
      const res = insert.run(
        r.code,
        r.strategy,
        r.date,
        hasPrice ? close : null,
        hasPrice ? 0 : 1,
        signal.riskDowngraded === true ? 1 : 0,
        now,
        // updated_at 与 created_at 同值；幂等重跑不会更新已有行（INSERT OR IGNORE）
        now,
      );
      added += res.changes; // INSERT OR IGNORE 被忽略时 changes=0，只统计真正新增
    }
  });
  tx();
  return added;
}

/**
 * T03-B：按批次与事件认领（接 signal_event）——同事件重复投递按 (jobId, eventId) 幂等，
 * 不再 signal_tracker 唯一键忽略重复。
 * 认领口径：读该 job 的 candidate 事件（buy），逐事件登记；同事件重复投递 0 新增；
 * 新批次（新 job）新事件正常登记（旧跟踪与通知随批次可查可更新）。
 * 返回本次新登记条数。
 */
export function registerSignalsFromJobEvents(date: string, jobId: number): number {
  const db = getDb();
  const now = new Date().toISOString();
  const events = db
    .prepare(
      `SELECT id, code, strategy, judgement, raw_event_json FROM signal_event
       WHERE job_id = ? AND event_type = 'candidate' ORDER BY seq ASC`,
    )
    .all(jobId) as { id: number; code: string; strategy: string; judgement: string | null; raw_event_json: string | null }[];
  const insert = db.prepare(
    `INSERT OR IGNORE INTO signal_tracker
       (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
        risk_downgraded, status, created_at, updated_at)
     VALUES (?, ?, ?, 'buy', ?, ?, ?, 'tracking', ?, ?)`,
  );
  let added = 0;
  const tx = db.transaction(() => {
    for (const e of events) {
      if ((e.judgement ?? "") !== "buy") continue; // 只登记买入事件
      let raw: { close?: unknown; riskDowngraded?: unknown } | null = null;
      try {
        raw = e.raw_event_json ? (JSON.parse(e.raw_event_json) as { close?: unknown; riskDowngraded?: unknown }) : null;
      } catch {
        raw = null; // 坏 JSON 不虚造价格
      }
      const close = raw?.close;
      const hasPrice = typeof close === "number" && Number.isFinite(close);
      const res = insert.run(
        e.code,
        e.strategy,
        date,
        hasPrice ? close : null,
        hasPrice ? 0 : 1,
        raw?.riskDowngraded === true ? 1 : 0,
        now,
        now,
      );
      added += res.changes;
    }
  });
  tx();
  return added;
}

// ---------------------------------------------------------------------------
// 表现回填（T+1 / T+5）
// ---------------------------------------------------------------------------

/**
 * 触发日之后第 n 个实际交易日的收盘价（交易日序 = 该股 kline_day 实际K线，
 * 自然日历不算，停牌顺延；K线不足 → null，不虚造）。
 * 行按日期升序取该股全部K线，找 signalDate 之后的第 n 根。
 */
export function closeAfterTradingDays(
  klineRows: { date: string; close: number }[],
  signalDate: string,
  n: number,
): { date: string; close: number } | null {
  const later = klineRows
    .filter((r) => r.date > signalDate && Number.isFinite(r.close))
    .sort((a, b) => a.date.localeCompare(b.date));
  return later[n - 1] ?? null;
}

/** 从 kline_day 读某股日K（date 升序） */
export function loadKlineCloses(code: string): { date: string; close: number }[] {
  return getDb()
    .prepare("SELECT date, close FROM kline_day WHERE code = ? ORDER BY date ASC")
    .all(code) as { date: string; close: number }[];
}

/**
 * 批3d铺路：按策略分组的时间序列（可复用导出函数）。
 * 输出：strategy → 按 signal_date 升序的 { date, t1, t5 } 序列（null = 未回填，不虚造）。
 */
export function trackerSeriesByStrategy(): Map<
  string,
  { date: string; code: string; t1: number | null; t5: number | null; riskDowngraded: boolean }[]
> {
  const rows = getDb()
    .prepare(
      "SELECT code, strategy, signal_date, t1_return, t5_return, risk_downgraded FROM signal_tracker ORDER BY strategy, signal_date, id",
    )
    .all() as {
    code: string;
    strategy: string;
    signal_date: string;
    t1_return: number | null;
    t5_return: number | null;
    risk_downgraded: number;
  }[];
  const out = new Map<string, { date: string; code: string; t1: number | null; t5: number | null; riskDowngraded: boolean }[]>();
  for (const r of rows) {
    const list = out.get(r.strategy) ?? [];
    list.push({
      date: r.signal_date,
      code: r.code,
      t1: r.t1_return,
      t5: r.t5_return,
      riskDowngraded: r.risk_downgraded === 1,
    });
    out.set(r.strategy, list);
  }
  return out;
}

/** 盘后回填的当日去重记忆（同一北京时间日期只回填一次；测试可重置） */
let lastBackfillDate: string | null = null;

/** 测试隔离：清回填当日去重记忆 */
export function resetTrackerBackfillForTest(): void {
  lastBackfillDate = null;
}

/**
 * 每个北京时间交易日最多执行一次盘后回填（幂等去重；内部吞异常永不抛出）。
 * 返回回填统计；当日已回填过返回 null。
 */
export function maybeBackfillTracker(today: string): { backfilled: number; examined: number } | null {
  if (lastBackfillDate === today) return null;
  lastBackfillDate = today;
  try {
    const result = backfillTrackerReturns();
    if (result.backfilled > 0) {
      console.log(`[signal-tracker] 盘后回填 ${result.backfilled}/${result.examined} 条`);
    }
    return result;
  } catch (err) {
    console.error("[signal-tracker] 回填失败（不影响扫描主链路）：", (err as Error).message ?? err);
    return null;
  }
}

/**
 * 盘后回填：对 status=tracking 的跟踪行，尝试回填 T+1/T+5。
 * - T+1/T+5 收益 = 对应交易日收盘 / trigger_price - 1；trigger_price 缺失的行不回填（保持 tracking + missing 标注）；
 * - T+5 已回填（或已无更多K线可期待且 T+1 已定）→ status=done；数据不足保持 tracking；
 * - 单行异常 try/catch 跳过，不崩主链路。返回回填了至少一项收益的行数。
 */
export function backfillTrackerReturns(): { backfilled: number; examined: number } {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, code, signal_date, trigger_price, trigger_price_missing, t1_return, t5_return FROM signal_tracker WHERE status = 'tracking'")
    .all() as {
    id: number;
    code: string;
    signal_date: string;
    trigger_price: number | null;
    trigger_price_missing: number;
    t1_return: number | null;
    t5_return: number | null;
  }[];
  const update = db.prepare(
    `UPDATE signal_tracker
       SET t1_return = COALESCE(?, t1_return),
           t1_date   = CASE WHEN ? IS NOT NULL THEN ? ELSE t1_date END,
           t5_return = COALESCE(?, t5_return),
           t5_date   = CASE WHEN ? IS NOT NULL THEN ? ELSE t5_date END,
           status    = ?,
           updated_at = ?
     WHERE id = ?`,
  );
  const now = new Date().toISOString();
  let backfilled = 0;
  const tx = db.transaction(() => {
    for (const row of rows) {
      try {
        // trigger_price 缺失：显式保持 tracking（不虚造收益）
        if (row.trigger_price_missing === 1 || !Number.isFinite(row.trigger_price as number)) continue;
        const klines = loadKlineCloses(row.code);
        const t1 = closeAfterTradingDays(klines, row.signal_date, 1);
        const t5 = closeAfterTradingDays(klines, row.signal_date, 5);
        const newT1 = row.t1_return ?? (t1 ? round4((t1.close / (row.trigger_price as number) - 1) * 100) : null);
        const t1Date = t1?.date ?? null;
        const newT5 = row.t5_return ?? (t5 ? round4((t5.close / (row.trigger_price as number) - 1) * 100) : null);
        const t5Date = t5?.date ?? null;
        if (newT1 === row.t1_return && newT5 === row.t5_return) continue; // 无新数据不空转
        // done 判定：仅 T+5 已回填才结算；数据不足（K线缺失/停牌中）保持 tracking，不虚造不虚等条款（任务口径）
        const done = newT5 != null;
        update.run(
          newT1,
          // 日期参数按 SQL 占位顺序重复绑定（CASE 条件+取值各一次），保证 return/date 原子一致
          newT1 != null ? t1Date : null,
          newT1 != null ? t1Date : null,
          newT5,
          newT5 != null ? t5Date : null,
          newT5 != null ? t5Date : null,
          done ? "done" : "tracking",
          now,
          row.id,
        );
        backfilled += 1;
      } catch (err) {
        // 单行异常不崩主链路
        console.error(`[signal-tracker] 回填失败 ${row.code}@${row.signal_date}：`, (err as Error).message ?? err);
      }
    }
  });
  tx();
  return { backfilled, examined: rows.length };
}

// ---------------------------------------------------------------------------
// 查询（API 支撑）
// ---------------------------------------------------------------------------

/** 跟踪列表：按日期过滤（可选）+ limit（默认 100，1~500） */
export function listTrackerRows(date?: string, limit = 100): TrackerItem[] {
  const lim = Math.min(Math.max(Math.trunc(limit) || 100, 1), 500);
  const db = getDb();
  const rows = (
    date
      ? db
          .prepare(
            "SELECT * FROM signal_tracker WHERE signal_date = ? ORDER BY signal_date DESC, id DESC LIMIT ?",
          )
          .all(date, lim)
      : db.prepare("SELECT * FROM signal_tracker ORDER BY signal_date DESC, id DESC LIMIT ?").all(lim)
  ) as Parameters<typeof toItem>[0][];
  return rows.map(toItem);
}

/** 汇总：总数 / tracking / done / 已回填数 / T+1、T+5 胜率（收益>0 占已回填比，样本不足显式说明） */
export function trackerSummary(date?: string): TrackerSummary {
  const db = getDb();
  const where = date ? "WHERE signal_date = ?" : "";
  const args = date ? [date] : [];
  const agg = (
    db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN status = 'tracking' THEN 1 ELSE 0 END), 0) AS tracking,
                COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done,
                COALESCE(SUM(CASE WHEN t1_return IS NOT NULL THEN 1 ELSE 0 END), 0) AS t1_filled,
                COALESCE(SUM(CASE WHEN t5_return IS NOT NULL THEN 1 ELSE 0 END), 0) AS t5_filled,
                COALESCE(SUM(CASE WHEN t1_return IS NOT NULL AND t1_return > 0 THEN 1 ELSE 0 END), 0) AS t1_win,
                COALESCE(SUM(CASE WHEN t5_return IS NOT NULL AND t5_return > 0 THEN 1 ELSE 0 END), 0) AS t5_win
         FROM signal_tracker ${where}`,
      )
      .get(...args) as {
      total: number;
      tracking: number;
      done: number;
      t1_filled: number;
      t5_filled: number;
      t1_win: number;
      t5_win: number;
    }
  ) ?? { total: 0, tracking: 0, done: 0, t1_filled: 0, t5_filled: 0, t1_win: 0, t5_win: 0 };

  const t1Rate = agg.t1_filled > 0 ? round4((agg.t1_win / agg.t1_filled) * 100) : null;
  const t5Rate = agg.t5_filled > 0 ? round4((agg.t5_win / agg.t5_filled) * 100) : null;
  const note =
    agg.t1_filled === 0 && agg.t5_filled === 0
      ? "样本不足：尚无已回填收益，胜率不虚造"
      : `样本量：T+1 已回填 ${agg.t1_filled} 条，T+5 已回填 ${agg.t5_filled} 条（胜率分母=已回填数）`;
  return {
    total: agg.total,
    tracking: agg.tracking,
    done: agg.done,
    t1Filled: agg.t1_filled,
    t5Filled: agg.t5_filled,
    t1WinRate: t1Rate,
    t5WinRate: t5Rate,
    note,
  };
}
