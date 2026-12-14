import type { Position, PositionInput } from "../shared/types.js";
import { HttpError, normalizeCode } from "../shared/codes.js";
import { getDb } from "./db.js";

function nowIso(): string {
  return new Date().toISOString();
}

function validateInput(input: Partial<PositionInput>): asserts input is PositionInput {
  const norm = normalizeCode(String(input.code ?? ""));
  if (!norm) {
    throw new HttpError(400, "无效的股票代码，示例：SH510500 / SZ000651 / HK00700 / USAAPL");
  }
  const qty = Number(input.quantity);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new HttpError(400, "数量必须是大于 0 的数字");
  }
  const cost = Number(input.costPrice);
  if (!Number.isFinite(cost) || cost < 0) {
    throw new HttpError(400, "成本价必须是不小于 0 的数字");
  }
  if (input.buyDate != null && input.buyDate !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(String(input.buyDate))) {
    throw new HttpError(400, "买入日期格式应为 YYYY-MM-DD");
  }
}

interface PositionRow {
  id: number;
  code: string;
  name: string;
  quantity: number;
  cost_price: number;
  buy_date: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
}

function rowToPosition(r: PositionRow): Position {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    quantity: r.quantity,
    costPrice: r.cost_price,
    buyDate: r.buy_date,
    note: r.note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listPositions(): Position[] {
  const rows = getDb()
    .prepare("SELECT * FROM positions ORDER BY created_at ASC, id ASC")
    .all() as PositionRow[];
  return rows.map(rowToPosition);
}

export function getPosition(id: number): Position {
  const row = getDb().prepare("SELECT * FROM positions WHERE id = ?").get(id) as
    | PositionRow
    | undefined;
  if (!row) throw new HttpError(404, `持仓不存在：id=${id}`);
  return rowToPosition(row);
}

export function createPosition(input: PositionInput): Position {
  validateInput(input);
  const norm = normalizeCode(input.code)!;
  const ts = nowIso();
  const name = (input.name ?? "").trim();
  const info = getDb()
    .prepare(
      `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      norm.code,
      name,
      Number(input.quantity),
      Number(input.costPrice),
      input.buyDate?.trim() ? input.buyDate.trim() : null,
      input.note?.trim() ? input.note.trim() : null,
      ts,
      ts,
    );
  return getPosition(Number(info.lastInsertRowid));
}

export function updatePosition(id: number, input: Partial<PositionInput>): Position {
  const existing = getPosition(id);
  const merged: PositionInput = {
    code: input.code ?? existing.code,
    name: input.name ?? existing.name,
    quantity: input.quantity ?? existing.quantity,
    costPrice: input.costPrice ?? existing.costPrice,
    buyDate: input.buyDate !== undefined ? input.buyDate : existing.buyDate,
    note: input.note !== undefined ? input.note : existing.note,
  };
  validateInput(merged);
  const norm = normalizeCode(merged.code)!;
  getDb()
    .prepare(
      `UPDATE positions
         SET code = ?, name = ?, quantity = ?, cost_price = ?, buy_date = ?, note = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      norm.code,
      (merged.name ?? "").trim(),
      Number(merged.quantity),
      Number(merged.costPrice),
      merged.buyDate && merged.buyDate.trim() ? merged.buyDate.trim() : null,
      merged.note?.trim() ? merged.note.trim() : null,
      nowIso(),
      id,
    );
  return getPosition(id);
}

export function deletePosition(id: number): { deleted: number } {
  const info = getDb().prepare("DELETE FROM positions WHERE id = ?").run(id);
  if (info.changes === 0) throw new HttpError(404, `持仓不存在：id=${id}`);
  return { deleted: info.changes };
}
