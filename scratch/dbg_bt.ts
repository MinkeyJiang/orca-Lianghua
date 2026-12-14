import { runBacktest } from "../src/server/backtest.ts";
function flatKlines(days: number, code = "SH600519") {
  const rows = [];
  for (let i = 0; i < days; i++) {
    const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
    rows.push({ code, date, open: 10, high: 10, low: 10, close: 10, volume: 10000, source: "test", updatedAt: "2026-01-01T00:00:00Z" });
  }
  return rows;
}
const stock = runBacktest(flatKlines(10, "SH600519"), { strategy: "ma_cross", initialCapital: 1000000, fast: 2, slow: 3 });
console.log("stock trades:", JSON.stringify(stock.trades));
console.log("stock closedTrades:", stock.closedTrades, "winRate:", stock.winRatePercent);
const etf = runBacktest(flatKlines(10, "SH510500"), { strategy: "ma_cross", initialCapital: 1000000, fast: 2, slow: 3 });
console.log("etf trades:", JSON.stringify(etf.trades));
