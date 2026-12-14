import { runBacktest } from "../src/server/backtest.ts";
const closes = [10, 10, 10, 10.5, 11.5, 13, 8, 8, 8, 8, 8];
const rows = closes.map((p, idx) => ({ code: "SH600519", date: new Date(Date.UTC(2026, 0, idx + 1)).toISOString().slice(0, 10), open: p, high: p, low: p, close: p, volume: 10000, source: "test", updatedAt: "z" }));
const u = runBacktest(rows, { strategy: "ma_cross", initialCapital: 1000000, fast: 2, slow: 3, slippageRate: 0.5, limitUpDown: false });
console.log(JSON.stringify(u.trades));
