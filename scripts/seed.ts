/**
 * Seed the dashboard with demo data so the UI is immediately usable:
 *   - 3 positions: SH510500 / HK00700 / USAAPL
 *   - 3 watchlist entries: SZ000651 / USQQQ / SH600519
 * Idempotent: skips entries that already exist.
 *
 *   pnpm seed
 */
import { openDb, closeDb, getDb } from "../src/server/db.ts";

const now = new Date().toISOString();

function upsertPosition(code: string, name: string, quantity: number, costPrice: number, buyDate: string | null) {
  const db = getDb();
  const existing = db.prepare("SELECT id FROM positions WHERE code = ?").get(code);
  if (existing) {
    console.log(`· 持仓已存在，跳过: ${code}`);
    return;
  }
  db.prepare(
    `INSERT INTO positions (code, name, quantity, cost_price, buy_date, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(code, name, quantity, costPrice, buyDate, "示例数据（可用界面编辑或删除）", now, now);
  console.log(`+ 持仓: ${code} ${name} x${quantity} @${costPrice}`);
}

function upsertWatch(code: string, name: string) {
  const db = getDb();
  const existing = db.prepare("SELECT id FROM watchlist WHERE code = ?").get(code);
  if (existing) {
    console.log(`· 自选已存在，跳过: ${code}`);
    return;
  }
  db.prepare("INSERT INTO watchlist (code, name, created_at) VALUES (?, ?, ?)").run(code, name, now);
  console.log(`+ 自选: ${code} ${name}`);
}

openDb();
upsertPosition("SH510500", "中证500ETF南方", 10000, 6.2, "2026-09-10");
upsertPosition("HK00700", "腾讯控股", 200, 320, "2026-08-20");
upsertPosition("USAAPL", "苹果", 50, 300, null);
upsertWatch("SZ000651", "格力电器");
upsertWatch("USQQQ", "纳指100ETF");
upsertWatch("SH600519", "贵州茅台");
closeDb();
console.log("完成。运行 pnpm dev 打开 http://localhost:3000");
