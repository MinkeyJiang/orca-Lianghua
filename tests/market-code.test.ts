/**
 * board-fe-2：market-code.js 纯函数单测（代码拆列 / 市场筛选 / 纯码归一）
 * 全站统一口径（PM 补充口径①②）：与 src/shared/codes.ts normalizeCode 推断规则对齐。
 * Node 侧直接 import ESM 纯 JS 模块（无 DOM 依赖，可测）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  splitCodeDisplay,
  matchesMarketFilter,
  pureCodeToFull,
  MARKET_FILTERS,
} from "../src/public/market-code.js";

// ---------------------------------------------------------------------------
// splitCodeDisplay：代码列拆「股市 | 代码」
// ---------------------------------------------------------------------------

test("splitCodeDisplay: 任务书四例", () => {
  assert.deepEqual(splitCodeDisplay("SZ000651"), { market: "SZ", marketLabel: "深圳", code: "000651" });
  assert.deepEqual(splitCodeDisplay("SH600519"), { market: "SH", marketLabel: "上海", code: "600519" });
  assert.deepEqual(splitCodeDisplay("HK00700"), { market: "HK", marketLabel: "港股", code: "00700" });
  assert.deepEqual(splitCodeDisplay("USAAPL"), { market: "US", marketLabel: "美股", code: "AAPL" });
});

test("splitCodeDisplay: 小写与点号容错", () => {
  assert.deepEqual(splitCodeDisplay("sz000651"), { market: "SZ", marketLabel: "深圳", code: "000651" });
  assert.deepEqual(splitCodeDisplay("US.BRK.B"), { market: "US", marketLabel: "美股", code: "BRKB" });
  assert.equal(splitCodeDisplay("sh600519").marketLabel, "上海");
});

test("splitCodeDisplay: 无前缀按形态推断（对齐 normalizeCode）", () => {
  assert.equal(splitCodeDisplay("600519").marketLabel, "上海");
  assert.equal(splitCodeDisplay("000651").marketLabel, "深圳");
  assert.equal(splitCodeDisplay("300750").marketLabel, "深圳");
  assert.equal(splitCodeDisplay("510500").marketLabel, "上海"); // ETF 5 开头=SH
  assert.deepEqual(splitCodeDisplay("700"), { market: "HK", marketLabel: "港股", code: "00700" });
  assert.deepEqual(splitCodeDisplay("aapl"), { market: "US", marketLabel: "美股", code: "AAPL" });
});

test("splitCodeDisplay: 非法输入 fallback 不抛出", () => {
  assert.deepEqual(splitCodeDisplay(""), { market: "", marketLabel: "未知", code: "" });
  assert.equal(splitCodeDisplay(null).marketLabel, "未知");
  assert.equal(splitCodeDisplay(undefined).code, "");
  // 未知形态（如带汉字）原样回显
  assert.equal(splitCodeDisplay("格力电器").code, "格力电器");
  assert.equal(splitCodeDisplay("格力电器").marketLabel, "未知");
});

// ---------------------------------------------------------------------------
// matchesMarketFilter：市场筛选口径（全部/大A/创业板/港股/美股）
// ---------------------------------------------------------------------------

test("matchesMarketFilter: 大A=SH+SZ主板不含创业板", () => {
  assert.equal(matchesMarketFilter("SH600519", "mainboard"), true);
  assert.equal(matchesMarketFilter("SZ000651", "mainboard"), true);
  assert.equal(matchesMarketFilter("SH510500", "mainboard"), true); // 沪市 ETF 属大A口径
  assert.equal(matchesMarketFilter("SZ300750", "mainboard"), false); // 创业板不算大A
  assert.equal(matchesMarketFilter("HK00700", "mainboard"), false);
  assert.equal(matchesMarketFilter("USAAPL", "mainboard"), false);
});

test("matchesMarketFilter: 创业板=SZ30开头", () => {
  assert.equal(matchesMarketFilter("SZ300750", "chinext"), true);
  assert.equal(matchesMarketFilter("SZ301260", "chinext"), true);
  assert.equal(matchesMarketFilter("SZ000651", "chinext"), false);
  assert.equal(matchesMarketFilter("SH600519", "chinext"), false);
});

test("matchesMarketFilter: 港股/美股前缀", () => {
  assert.equal(matchesMarketFilter("HK00700", "hk"), true);
  assert.equal(matchesMarketFilter("SH600519", "hk"), false);
  assert.equal(matchesMarketFilter("USAAPL", "us"), true);
  assert.equal(matchesMarketFilter("SZ000651", "us"), false);
});

test("matchesMarketFilter: 全部恒真", () => {
  for (const f of MARKET_FILTERS) {
    if (f.key === "all") assert.equal(matchesMarketFilter("SZ000651", f.key), true);
  }
});

test("matchesMarketFilter: 非all筛选下不误中其它市场", () => {
  // SZ000651 主板股：大A真；创业板/港股/美股假
  assert.equal(matchesMarketFilter("SZ000651", "mainboard"), true);
  assert.equal(matchesMarketFilter("SZ000651", "chinext"), false);
  assert.equal(matchesMarketFilter("SZ000651", "hk"), false);
  assert.equal(matchesMarketFilter("SZ000651", "us"), false);
});

test("matchesMarketFilter: 未知代码非all不命中", () => {
  assert.equal(matchesMarketFilter("", "hk"), false);
  assert.equal(matchesMarketFilter(null, "us"), false);
  assert.equal(matchesMarketFilter("格力电器", "hk"), false);
});

test("MARKET_FILTERS: 五选项固定顺序（PM 口径②）", () => {
  assert.deepEqual(
    MARKET_FILTERS.map((f) => f.label),
    ["全部", "大A", "创业板", "港股", "美股"],
  );
});

// ---------------------------------------------------------------------------
// pureCodeToFull：搜索纯代码归一（对齐 normalizeCode 推断，不另造）
// ---------------------------------------------------------------------------

test("pureCodeToFull: 6位纯数字按开头推断沪深", () => {
  assert.equal(pureCodeToFull("000651"), "SZ000651"); // 0 开头=深圳
  assert.equal(pureCodeToFull("300750"), "SZ300750"); // 3 开头=深圳（创业板）
  assert.equal(pureCodeToFull("600519"), "SH600519"); // 6 开头=上海
  assert.equal(pureCodeToFull("510500"), "SH510500"); // 5 开头=SH（ETF）
  assert.equal(pureCodeToFull("900901"), "SH900901"); // 9 开头=SH（B股）
});

test("pureCodeToFull: 纯数字≤5位归港股补零；纯字母归美股", () => {
  assert.equal(pureCodeToFull("700"), "HK00700");
  assert.equal(pureCodeToFull("9988"), "HK09988");
  assert.equal(pureCodeToFull("AAPL"), "USAAPL");
  assert.equal(pureCodeToFull("TSLA"), "USTSLA");
});

test("pureCodeToFull: 非纯码返回 null 走既有搜索逻辑", () => {
  assert.equal(pureCodeToFull("格力"), null);
  assert.equal(pureCodeToFull(""), null);
  assert.equal(pureCodeToFull("SH600519"), null); // 已带前缀：走既有逻辑
  assert.equal(pureCodeToFull("1234567"), null); // 7 位非法
});
