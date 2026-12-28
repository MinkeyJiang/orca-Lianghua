// 期1C quote 对账（影子）：同花顺 quote 的 prev_price（昨收） vs 平台 kline_day 最新 close（昨收语义）
// 可比性：同标的 600519.SH；「昨收」字段两侧同语义；平台 kline 最新=2026-12-17（今天 12-28，
// 中间平台未拉数——prev_price 应=最近交易日收盘，需与同花顺侧 prev_price 是否同日核对）。
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMigrations } from "/Users/minkey/orca/workspaces/orca-Lianghua/hithink-source-1a/src/server/migrations.ts";
import { ifindShadowFetch } from "/Users/minkey/orca/workspaces/orca-Lianghua/hithink-source-1a/src/server/hithink/ifindAdapter.ts";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hithink-1c-quote-"));
const db = new Database(path.join(tmpDir, "quote.db"));
db.pragma("foreign_keys = ON");
runMigrations(db);
const result = await ifindShadowFetch(
  { domain: "quote", assetClass: "stock", instrumentId: "SH600519" },
  { db, timeoutMs: 30000 },
);
if (!result.ok) {
  console.log(`quote 取数失败：${result.errorCode}: ${result.reason}`);
} else {
  const clean = db.prepare(`SELECT payload_std FROM clean_revision WHERE id = ?`).get(result.cleanRevisionId);
  const payload = JSON.parse(clean.payload_std);
  const row = payload.rows[0];
  console.log("=== quote 对账（影子路径） ===");
  console.log("同花顺 quote:", JSON.stringify(row.std));
  console.log("readyAt:", row.eventAt, "requestId:", payload.provenance.requestId);
  // 平台侧锚点
  const prod = new Database("/Users/minkey/智能体工作空间/orca-Lianghua/data/dashboard.db", { readonly: true });
  const last = prod.prepare("SELECT date, close FROM kline_day WHERE code='SH600519' ORDER BY date DESC LIMIT 1").get();
  prod.close();
  console.log("平台最新 kline（昨收语义锚点）:", JSON.stringify(last));
  // prev_price 对昨收
  if (row.std.prevPrice != null && last) {
    const delta = row.std.prevPrice - last.close;
    const verdict = Math.abs(delta) <= 0.01 ? "MATCH" : "CONFLICT";
    console.log(`prevPrice(同花顺)=${row.std.prevPrice} vs 最新 kline close(平台)=${last.close}（${last.date}）Δ=${delta.toFixed(2)} → ${verdict}`);
    console.log(`注：平台 kline 停在 ${last.date}；若同花顺 prev_price 对应更近的交易日（中间有行情未拉），差异=平台数据滞后非源冲突`);
  }
}
db.close();
for (const s of ["", "-wal", "-shm"]) fs.rmSync(path.join(tmpDir, "quote.db") + s, { force: true });
fs.rmSync(tmpDir, { recursive: true, force: true });
