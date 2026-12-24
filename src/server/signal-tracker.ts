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
  /** T10：批次/版本引用（v14；存量旧行 NULL=旧批次不可验证，不虚造） */
  batch_job_id: number | null;
  revision_id: number | null;
  snapshot_id: string | null;
  /** T10：期限级缺回填原因（停牌/缺K线/价格缺失；null=无缺因可解释） */
  t1_missing_reason: string | null;
  t5_missing_reason: string | null;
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
  /** T10：期限级缺回填原因（null=已回填或无缺因；不虚造） */
  t1MissingReason: string | null;
  t5MissingReason: string | null;
  /** T10：批次/版本引用（null=旧批次无引用，不虚造） */
  batchJobId: number | null;
  revisionId: number | null;
  snapshotId: string | null;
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
  t1_missing_reason?: string | null;
  t5_missing_reason?: string | null;
  batch_job_id?: number | null;
  revision_id?: number | null;
  snapshot_id?: string | null;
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
    t1MissingReason: row.t1_missing_reason ?? null,
    t5MissingReason: row.t5_missing_reason ?? null,
    batchJobId: row.batch_job_id ?? null,
    revisionId: row.revision_id ?? null,
    snapshotId: row.snapshot_id ?? null,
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
 * T10：登记行绑定批次/版本引用（batch_job_id/revision_id/snapshot_id = job 行），
 * A10 分母按批次隔离可追溯；exit/blocked 事件不入（只有 buy 候选进跟踪分母）。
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
  // T10：批次/版本引用取 job 行（revision_id/snapshot_id 与事件写入同源，裁定⑤延续）
  const job = db.prepare("SELECT id, strategy_revision_id, snapshot_id FROM job WHERE id = ?").get(jobId) as
    | { id: number; strategy_revision_id: number; snapshot_id: string | null }
    | undefined;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO signal_tracker
       (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing,
        risk_downgraded, status, batch_job_id, revision_id, snapshot_id, created_at, updated_at)
     VALUES (?, ?, ?, 'buy', ?, ?, ?, 'tracking', ?, ?, ?, ?, ?)`,
  );
  let added = 0;
  const tx = db.transaction(() => {
    for (const e of events) {
      if ((e.judgement ?? "") !== "buy") continue; // 只登记买入事件（exit/blocked 不进跟踪分母）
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
        job?.id ?? null,
        job?.strategy_revision_id ?? null,
        job?.snapshot_id ?? null,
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

// ---------------------------------------------------------------------------
// T10：市场日口径定位（E12：「第 N 根 K 行」≠「第 N 个市场交易日」）
// ---------------------------------------------------------------------------

/** 可注入的交易日历（YYYY-MM-DD 集合；null = 未知） */
export type MarketCalendar = { isMarketDay: (date: string) => boolean } | null;

/**
 * 信号日之后第 n 个「市场交易日」的收盘价（停牌不顺延，C10/R10）：
 * - 市场日序 = 日历（可注入；缺省回退剔除周六日的近似口径，A10 输出 basis 显式标 fallback）；
 * - 从 signalDate 严格向后数 n 个市场日 → 定位日；该日该股无有效 K 线（停牌/缺行使）
 *   → null（缺因=停牌/缺K线，不取第 n+1 日，数据不虚造）——与 closeAfterTradingDays（旧 K 行口径）并存；
 * - 市场日总数不足 n（日历尽头）→ null（缺因=市场日不足）。
 * 纯度：calendar 可注入（测试不依赖侧车）；缺省日历不含 signalDate 自身（严格晚于）。
 */
export function closeOnMarketDay(
  code: string,
  signalDate: string,
  n: number,
  calendar?: (date: string) => boolean,
): { date: string; close: number } | null {
  if (!Number.isInteger(n) || n <= 0) return null;
  const isMarketDay =
    calendar ??
    ((d: string) => {
      // 缺省近似市场日：剔除周六日（降级口径；真实节假日不识别，basis 标注 fallback）
      const day = new Date(`${d}T00:00:00Z`).getUTCDay();
      return day >= 1 && day <= 5;
    });
  // 从 signalDate 向后数 n 个市场日（严格晚于 signalDate）
  let cur = signalDate;
  let found = 0;
  for (let i = 0; i < 3650; i++) {
    // 10 年硬顶：日历异常时不无限循环
    const t = Date.parse(`${cur}T00:00:00Z`) + 86400000;
    cur = new Date(t).toISOString().slice(0, 10);
    if (isMarketDay(cur)) {
      found += 1;
      if (found === n) break;
    }
  }
  if (found < n) return null; // 市场日不足（日历尽头/异常），不虚造
  const row = getDb()
    .prepare("SELECT date, close FROM kline_day WHERE code = ? AND date = ?")
    .get(code, cur) as { date: string; close: number } | undefined;
  if (!row || !Number.isFinite(row.close)) return null; // 定位日停牌/缺 K 线：留空不顺延
  return { date: row.date, close: row.close };
}

/** 定位第 n 个市场日（不读 K 线；回填与 A10 输出共用） */
export function marketDayAfter(signalDate: string, n: number, calendar?: (date: string) => boolean): string | null {
  if (!Number.isInteger(n) || n <= 0) return null;
  const isMarketDay =
    calendar ??
    ((d: string) => {
      const day = new Date(`${d}T00:00:00Z`).getUTCDay();
      return day >= 1 && day <= 5;
    });
  let cur = signalDate;
  let found = 0;
  for (let i = 0; i < 3650; i++) {
    const t = Date.parse(`${cur}T00:00:00Z`) + 86400000;
    cur = new Date(t).toISOString().slice(0, 10);
    if (isMarketDay(cur)) {
      found += 1;
      if (found === n) return cur;
    }
  }
  return null;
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
/**
 * 盘后回填：对 status=tracking 的跟踪行，尝试回填 T+1/T+5。
 * - T10 市场日口径（C10/R10，E12）：T+1/T+5 = 触发日后第 1/第 5 个「市场交易日」收盘相对
 *   trigger_price 的涨跌幅；定位日停牌/缺 K 线 → 该期限留空 null + missingReason（停牌不顺延，
 *   不取第 6 日）；缺省日历 = 剏除周六日近似（真实日历可后续注入，basis 显式标注）；
 * - trigger_price 缺失的行不回填（保持 tracking + missing 标注，缺因=信号价缺失）；
 * - T+5 已回填 → status=done；数据不足保持 tracking；旧 K 行口径（closeAfterTradingDays）保留兼容；
 * - 单行异常 try/catch 跳过，不崩主链路。返回回填了至少一项收益的行数。
 */
export function backfillTrackerReturns(): { backfilled: number; examined: number } {
  const db = getDb();
  const rows = db
    .prepare("SELECT id, code, signal_date, trigger_price, trigger_price_missing, t1_return, t1_date, t5_return, t5_date FROM signal_tracker WHERE status = 'tracking'")
    .all() as {
    id: number;
    code: string;
    signal_date: string;
    trigger_price: number | null;
    trigger_price_missing: number;
    t1_return: number | null;
    t1_date: string | null;
    t5_return: number | null;
    t5_date: string | null;
  }[];
  const update = db.prepare(
    `UPDATE signal_tracker
       SET t1_return = COALESCE(?, t1_return),
           t1_date   = CASE WHEN ? IS NOT NULL THEN ? ELSE t1_date END,
           t5_return = COALESCE(?, t5_return),
           t5_date   = CASE WHEN ? IS NOT NULL THEN ? ELSE t5_date END,
           t1_missing_reason = CASE WHEN ? IS NOT NULL THEN ? ELSE t1_missing_reason END,
           t5_missing_reason = CASE WHEN ? IS NOT NULL THEN ? ELSE t5_missing_reason END,
           status    = ?,
           updated_at = ?
     WHERE id = ?`,
  );
  const now = new Date().toISOString();
  let backfilled = 0;
  const tx = db.transaction(() => {
    for (const row of rows) {
      try {
        // trigger_price 缺失：显式保持 tracking（不虚造收益），缺因可解释。
        // F3（PM 终审修复）：v15 加列后 UPDATE 占位 13 个（t1_return/t1_date×2/t5_return/
        // t5_date×2/t1_missing_reason×2/t5_missing_reason×2/status/updated_at/id），
        // 修复前仅 11 实参 → better-sqlite3 RangeError 被 catch 吞掉，缺因落库是死代码；
        // 现补齐 13 实参：缺因正确映射到 t1_missing_reason（CASE ? IS NOT NULL 触发写入），
        // t5_missing_reason 保持 null（该分支只指认 T+1 缺因，不虚造 T+5 缺因）。
        if (row.trigger_price_missing === 1 || !Number.isFinite(row.trigger_price as number)) {
          update.run(
            null,                                                     // t1_return = COALESCE(?, t1_return)
            null, null,                                               // t1_date CASE 条件+取值
            null,                                                     // t5_return = COALESCE(?, t5_return)
            null, null,                                               // t5_date CASE 条件+取值
            "信号价缺失（trigger_price_missing=1）不回填不虚造",       // t1_missing_reason CASE 条件
            "信号价缺失（trigger_price_missing=1）不回填不虚造",       // t1_missing_reason CASE 取值
            null, null,                                               // t5_missing_reason CASE 条件+取值（保持 null，不覆写）
            "tracking",                                               // status
            now,                                                      // updated_at
            row.id,                                                   // WHERE id
          );
          continue;
        }
        // T10 市场日口径：先定位第 1/第 5 个市场日，再看该日有无该股 K 线（停牌不顺延）
        const t1MarketDay = marketDayAfter(row.signal_date, 1);
        const t5MarketDay = marketDayAfter(row.signal_date, 5);
        const t1 = t1MarketDay
          ? (db.prepare("SELECT close FROM kline_day WHERE code = ? AND date = ?").get(row.code, t1MarketDay) as { close: number } | undefined)
          : undefined;
        const t5 = t5MarketDay
          ? (db.prepare("SELECT close FROM kline_day WHERE code = ? AND date = ?").get(row.code, t5MarketDay) as { close: number } | undefined)
          : undefined;
        const newT1 = row.t1_return ?? (t1 && Number.isFinite(t1.close)
          ? round4((t1.close / (row.trigger_price as number) - 1) * 100)
          : null);
        const newT5 = row.t5_return ?? (t5 && Number.isFinite(t5.close)
          ? round4((t5.close / (row.trigger_price as number) - 1) * 100)
          : null);
        const t1Date = newT1 != null && t1MarketDay ? t1MarketDay : null;
        const t5Date = newT5 != null && t5MarketDay ? t5MarketDay : null;
        // 期限级缺因：定位到了市场日但无 K 线 → 停牌/缺K线；市场日不足 → 市场日不足；不覆写已有原因
        const t1Reason =
          row.t1_return != null ? null
          : t1MarketDay && t1 && Number.isFinite(t1.close) ? null
          : t1MarketDay ? "停牌或缺K线：T+1 市场日无有效收盘价（不顺延）"
          : "市场日不足：无法定位 T+1 市场日";
        const t5Reason =
          row.t5_return != null ? null
          : t5MarketDay && t5 && Number.isFinite(t5.close) ? null
          : t5MarketDay ? "停牌或缺K线：T+5 市场日无有效收盘价（不顺延，不取第 6 日）"
          : "市场日不足：无法定位 T+5 市场日";
        if (newT1 === row.t1_return && newT5 === row.t5_return && !t1Reason && !t5Reason) continue; // 无新数据不空转
        // 计数口径：只有真正回填了收益（新 return 或新日期）才算 backfilled；仅写缺因不计数（不空转）
        const progressed = (newT1 !== row.t1_return) || (newT5 !== row.t5_return) || (t1Date != null && t1Date !== row.t1_date) || (t5Date != null && t5Date !== row.t5_date);
        // done 判定：仅 T+5 已回填才结算；停牌留空保持 tracking（不虚造不虚等条款）
        const done = newT5 != null;
        update.run(
          newT1,
          // 日期参数按 SQL 占位顺序重复绑定（CASE 条件+取值各一次），保证 return/date 原子一致
          t1Date,
          t1Date,
          newT5,
          t5Date,
          t5Date,
          t1Reason,
          t1Reason,
          t5Reason,
          t5Reason,
          done ? "done" : "tracking",
          now,
          row.id,
        );
        if (progressed) backfilled += 1;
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

// ---------------------------------------------------------------------------
// T10：A10 跟踪查询（分母口径 C10 —— 各期限独立分母，仅已回填进入各自分母）
// ---------------------------------------------------------------------------

/** A10 跟踪查询行（records 元素；缺价/缺回填保留 null 与 missingReason，不推移日期） */
export interface TrackingRecord {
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
  t1MissingReason: string | null;
  t5Return: number | null;
  t5Date: string | null;
  t5MissingReason: string | null;
  /** 批次/版本引用（null = 旧批次无引用，不虚造） */
  batchJobId: number | null;
  revisionId: number | null;
  snapshotId: string | null;
}

/** A10 tracking 查询输出（v2 信封 data 部分） */
export interface TrackingQueryResult {
  records: TrackingRecord[];
  /** T+1 最新市场日（已回填行最大 t1_date；无 → null 不虚造） */
  t1Date: string | null;
  /** T+5 最新市场日（同上） */
  t5Date: string | null;
  /** 应回填数 = 登记在册 buy 跟踪行数（每期限同基线；exit/blocked 不在此列） */
  eligibleN: number;
  /** 已回填数（各期限独立；C10：胜率分母=已回填数，仅已回填进入各自分母） */
  filledN: { t1: number; t5: number };
  /** T+1/T+5 胜率（分母=各自已回填数；零样本 null 不虚造） */
  t1WinRate: number | null;
  t5WinRate: number | null;
  /** 统计口径显式标注（市场日或 K 行；停牌差异可见） */
  denominatorBasis: string;
  /** 下页游标（最后一条 id；无更多行 null） */
  cursor: string | null;
}

/** A10 查询参数（jobId/revisionId 版本隔离过滤；cursor 翻页；type 信号类型） */
export interface TrackingQuery {
  jobId?: number;
  revisionId?: number;
  cursor?: string;
  type?: string;
  limit?: number;
}

/**
 * T10 分母口径（C10）：登记在册的 buy 跟踪行 = 每期限的应回填基数（eligibleN）；
 * 已回填行数 = 各期限独立的已回填分母（filledN.t1/filledN.t5）——3 候选 2 完成 T+1、
 * 1 完成 T+5 → 两个分母分别 2 和 1（不互相污染）。胜率分母=已回填数。
 * 排除：exit/blocked 信号不进跟踪（登记侧过滤），离场/拦截天然不在分母。
 * 批次隔离：jobId/revisionId 过滤 → 旧批次分母不因新批次变化（旧批次不重计）。
 * 口径标注：denominatorBasis = "market-day"（回填按市场交易日定位，停牌不顺延留空）；
 * 附注说明旧 K 行口径差异（E12）。
 */
export function trackingBatchQuery(
  q: TrackingQuery = {},
): TrackingQueryResult {
  const db = getDb();
  const where: string[] = ["1=1"];
  const args: (string | number)[] = [];
  if (q.jobId != null && Number.isInteger(q.jobId) && q.jobId > 0) {
    where.push("batch_job_id = ?");
    args.push(q.jobId);
  }
  if (q.revisionId != null && Number.isInteger(q.revisionId) && q.revisionId > 0) {
    where.push("revision_id = ?");
    args.push(q.revisionId);
  }
  if (q.type != null && q.type.trim() !== "") {
    where.push("signal_type = ?");
    args.push(q.type.trim());
  }
  // cursor 翻页：id 严格递增（稳定顺序；不重复不漏行）
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 500), 1), 500);
  const cursorId = q.cursor != null && /^\d+$/.test(String(q.cursor)) ? Number(q.cursor) : null;
  if (cursorId != null) {
    where.push("id > ?");
    args.push(cursorId);
  }
  const sql = `SELECT * FROM signal_tracker WHERE ${where.join(" AND ")} ORDER BY id ASC LIMIT ${limit + 1}`;
  const rows = db.prepare(sql).all(...args) as (Parameters<typeof toItem>[0] & {
    batch_job_id: number | null;
    revision_id: number | null;
    snapshot_id: string | null;
    t1_missing_reason: string | null;
    t5_missing_reason: string | null;
  })[];
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const records: TrackingRecord[] = page.map((r) => ({
    id: r.id,
    code: r.code,
    strategy: r.strategy,
    signalDate: r.signal_date,
    signalType: r.signal_type,
    triggerPrice: r.trigger_price,
    triggerPriceMissing: r.trigger_price_missing === 1,
    riskDowngraded: r.risk_downgraded === 1,
    status: r.status === "done" ? "done" : "tracking",
    t1Return: r.t1_return,
    t1Date: r.t1_date,
    t1MissingReason: r.t1_missing_reason ?? null,
    t5Return: r.t5_return,
    t5Date: r.t5_date,
    t5MissingReason: r.t5_missing_reason ?? null,
    batchJobId: r.batch_job_id ?? null,
    revisionId: r.revision_id ?? null,
    snapshotId: r.snapshot_id ?? null,
  }));
  // 分母聚合：eligibleN=登记在册 buy 行（全部过滤后基数）；filledN=各期限已回填（独立）
  const eligibleN = records.length;
  const filledT1 = records.filter((r) => r.t1Return != null).length;
  const filledT5 = records.filter((r) => r.t5Return != null).length;
  const winT1 = records.filter((r) => r.t1Return != null && r.t1Return > 0).length;
  const winT5 = records.filter((r) => r.t5Return != null && r.t5Return > 0).length;
  const t1Date = records.reduce<string | null>((acc, r) => (r.t1Date && (!acc || r.t1Date > acc) ? r.t1Date : acc), null);
  const t5Date = records.reduce<string | null>((acc, r) => (r.t5Date && (!acc || r.t5Date > acc) ? r.t5Date : acc), null);
  return {
    records,
    t1Date,
    t5Date,
    eligibleN,
    filledN: { t1: filledT1, t5: filledT5 },
    t1WinRate: filledT1 > 0 ? round4((winT1 / filledT1) * 100) : null,
    t5WinRate: filledT5 > 0 ? round4((winT5 / filledT5) * 100) : null,
    denominatorBasis:
      "market-day（市场日口径：T+N=触发日后第 N 个市场交易日收盘；停牌留空不顺延。" +
      "各期限独立分母，仅已回填进入各自分母；旧 K 行顺延口径见 closeAfterTradingDays（并存对照，E12））",
    cursor: hasMore && page.length > 0 ? String(page[page.length - 1]!.id) : null,
  };
}
