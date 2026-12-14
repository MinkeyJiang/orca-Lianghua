import type { WatchItem } from "../shared/types.js";
import { HttpError, normalizeCode } from "../shared/codes.js";
import { getDb } from "./db.js";

interface WatchRow {
  id: number;
  code: string;
  name: string;
  created_at: string;
}

function rowToWatch(r: WatchRow): WatchItem {
  return { id: r.id, code: r.code, name: r.name, createdAt: r.created_at };
}

export function listWatchlist(): WatchItem[] {
  const rows = getDb()
    .prepare("SELECT * FROM watchlist ORDER BY created_at ASC, id ASC")
    .all() as WatchRow[];
  return rows.map(rowToWatch);
}

export function addWatch(code: string, name = ""): WatchItem {
  const norm = normalizeCode(code);
  if (!norm) {
    throw new HttpError(400, "无效的股票代码，示例：SH510500 / SZ000651 / HK00700 / USAAPL");
  }
  try {
    const info = getDb()
      .prepare("INSERT INTO watchlist (code, name, created_at) VALUES (?, ?, ?)")
      .run(norm.code, (name ?? "").trim(), new Date().toISOString());
    return {
      id: Number(info.lastInsertRowid),
      code: norm.code,
      name: (name ?? "").trim(),
      createdAt: new Date().toISOString(),
    };
  } catch (e) {
    if (String((e as Error).message).includes("UNIQUE")) {
      throw new HttpError(409, `已在自选列表中：${norm.code}`);
    }
    throw e;
  }
}

export function updateWatchName(code: string, name: string): WatchItem | null {
  const norm = normalizeCode(code);
  if (!norm) throw new HttpError(400, "无效的股票代码");
  const info = getDb()
    .prepare("UPDATE watchlist SET name = ? WHERE code = ?")
    .run((name ?? "").trim(), norm.code);
  if (info.changes === 0) return null;
  const row = getDb().prepare("SELECT * FROM watchlist WHERE code = ?").get(norm.code) as WatchRow;
  return rowToWatch(row);
}

export function removeWatch(codeOrId: string | number): { deleted: number } {
  const info =
    typeof codeOrId === "number" || /^\d+$/.test(String(codeOrId))
      ? getDb().prepare("DELETE FROM watchlist WHERE id = ?").run(Number(codeOrId))
      : (() => {
          const norm = normalizeCode(String(codeOrId));
          if (!norm) throw new HttpError(400, "无效的股票代码");
          return getDb().prepare("DELETE FROM watchlist WHERE code = ?").run(norm.code);
        })();
  if (info.changes === 0) throw new HttpError(404, `自选不存在：${codeOrId}`);
  return { deleted: info.changes };
}
