import type { KlineRow, KlineSyncResult, Kline } from "../shared/types.js";
import { HttpError, normalizeCode } from "../shared/codes.js";
import { getDb } from "./db.js";
import { getKlines as fetchKlines } from "./quotes.js";

interface KlineDayRow {
  code: string;
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  source: string | null;
  updated_at: string;
}

function rowToKlineRow(r: KlineDayRow): KlineRow {
  return {
    code: r.code,
    date: r.date,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
    source: r.source,
    updatedAt: r.updated_at,
  };
}

export function getStoredKlines(code: string, limit = 500): KlineRow[] {
  const norm = normalizeCode(code);
  if (!norm) throw new HttpError(400, `无效的股票代码：${code}`);
  // 取最近 limit 根（按日期倒序取再正序返回），保证回测窗口从最新数据往回数
  const rows = getDb()
    .prepare("SELECT * FROM (SELECT * FROM kline_day WHERE code = ? ORDER BY date DESC LIMIT ?) ORDER BY date ASC")
    .all(norm.code, limit) as KlineDayRow[];
  return rows.map(rowToKlineRow);
}

/**
 * Pull day-K from stock-api and upsert into SQLite (incremental by (code, date)).
 * Rows with the same date are overwritten only when any OHLCV value changed.
 */
export async function syncKlines(
  code: string,
  options: { count?: number } = {},
): Promise<KlineSyncResult> {
  const norm = normalizeCode(code);
  if (!norm) throw new HttpError(400, `无效的股票代码：${code}`);
  const count = Math.min(Math.max(options.count ?? 120, 1), 800);

  const fetchedRows: Kline[] = await fetchKlines(norm.code, { period: "day", count });
  if (!Array.isArray(fetchedRows) || fetchedRows.length === 0) {
    throw new HttpError(502, `日K获取失败：${norm.code}（数据源未返回数据）`);
  }

  const db = getDb();
  const now = new Date().toISOString();
  const selectStmt = db.prepare(
    "SELECT open, high, low, close, volume FROM kline_day WHERE code = ? AND date = ?",
  );
  const insertStmt = db.prepare(
    `INSERT INTO kline_day (code, date, open, high, low, close, volume, source, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(code, date) DO UPDATE SET
       open = excluded.open,
       high = excluded.high,
       low = excluded.low,
       close = excluded.close,
       volume = excluded.volume,
       source = excluded.source,
       updated_at = excluded.updated_at`,
  );

  let inserted = 0;
  let updated = 0;
  const tx = db.transaction(() => {
    for (const k of fetchedRows) {
      if (!k || !k.date || !Number.isFinite(k.close)) continue;
      const open = Number(k.open);
      const high = Number(k.high);
      const low = Number(k.low);
      const close = Number(k.close);
      if (![open, high, low, close].every(Number.isFinite)) continue;
      const volume = k.volume != null && Number.isFinite(Number(k.volume)) ? Number(k.volume) : null;
      const existing = selectStmt.get(norm.code, k.date) as
        | { open: number; high: number; low: number; close: number; volume: number | null }
        | undefined;
      if (!existing) {
        insertStmt.run(norm.code, k.date, open, high, low, close, volume, k.source ?? null, now);
        inserted += 1;
      } else {
        const same =
          existing.open === open &&
          existing.high === high &&
          existing.low === low &&
          existing.close === close &&
          (existing.volume ?? null) === volume;
        if (!same) {
          insertStmt.run(norm.code, k.date, open, high, low, close, volume, k.source ?? null, now);
          updated += 1;
        }
      }
    }
  });
  tx();

  const range = db
    .prepare("SELECT MIN(date) AS start, MAX(date) AS end FROM kline_day WHERE code = ?")
    .get(norm.code) as { start: string | null; end: string | null };

  return {
    code: norm.code,
    fetched: fetchedRows.length,
    inserted,
    updated,
    latestDate: range.end ?? null,
    rangeStart: range.start ?? null,
    rangeEnd: range.end ?? null,
  };
}
