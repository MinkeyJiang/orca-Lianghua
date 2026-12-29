/* eslint-disable */
// board-fe-2：代码列拆分纯函数（全站统一口径，PM 补充口径①）
// ================================
// 所有展示代码的表格列（持仓/自选/涨幅榜/搜索结果/market.html 热力盯盘等）统一
// 用 splitCodeDisplay 拆为「股市 | 代码」两列；映射规则与 src/shared/codes.ts
// normalizeCode 的市场判定口径对齐（SH/SZ/HK/US 前缀，6 位纯数字推断规则一致），
// 前端无构建步骤，故独立成一份纯 JS 模块（market-code.js），供各页 <script type="module"> 复用，
// 不得各页各写一套映射（PM 口径①）。Node 侧测试（tests/market-code.test.ts）直接 import 本文件。
//
// 纯函数、无 DOM 依赖、无网络依赖；输入非法时返回 fallback，不抛出。

/**
 * 代码 → { market, marketLabel, code }。
 * 规则（与 shared/codes.ts normalizeCode 口径一致）：
 * - SH600519 → 上海 | 600519；SZ000651 → 深圳 | 000651
 * - HK00700  → 港股 | 00700（保留 5 位零填充原样）
 * - USAAPL   → 美股 | AAPL；US.BRK.B → 美股 | BRKB
 * - 未知前缀/空值 → fallback（股市「未知」或传入的兜底值，代码原样）
 */
export function splitCodeDisplay(raw) {
  const s = String(raw ?? "").trim().toUpperCase();
  if (!s) return { market: "", marketLabel: "未知", code: "" };
  const m = /^(SH|SZ|HK|US)[.·]?(.+)$/.exec(s);
  if (m) {
    const prefix = m[1];
    let rest = String(m[2] ?? "").trim();
    if (prefix === "US") {
      rest = rest.replace(/[^A-Z0-9]/g, "");
      return { market: "US", marketLabel: "美股", code: rest || s };
    }
    rest = rest.replace(/[.\s]/g, "");
    if (prefix === "HK") return { market: "HK", marketLabel: "港股", code: rest || s };
    return { market: prefix, marketLabel: prefix === "SH" ? "上海" : "深圳", code: rest || s };
  }
  // 无前缀：按形态推断（与 normalizeCode 推断规则一致，不另造）
  if (/^\d{6}$/.test(s)) {
    if (/^(5|6|9)/.test(s)) return { market: "SH", marketLabel: "上海", code: s };
    return { market: "SZ", marketLabel: "深圳", code: s };
  }
  if (/^\d{1,5}$/.test(s)) return { market: "HK", marketLabel: "港股", code: s.padStart(5, "0") };
  if (/^[A-Z]{1,6}$/.test(s)) return { market: "US", marketLabel: "美股", code: s };
  return { market: "", marketLabel: "未知", code: s };
}

/**
 * 市场筛选口径（PM 补充口径②：全部/大A/创业板/港股/美股 五选项）。
 * - 全部 all：不过滤
 * - 大A mainboard：SH+SZ 主板与中小板——SH 全部（6 开头股票/5 开头 ETF 均属沪市主板体系）
 *   + SZ 00 开头（主板/中小板）；不含创业板（SZ 30 开头）。
 * - 创业板 chinext：SZ 30 开头。
 * - 港股 hk：HK 前缀。美股 us：US 前缀。
 * 行为为前端过滤（数据已在页面）；空结果由调用方如实显示「该市场无标的」。
 */
export const MARKET_FILTERS = [
  { key: "all", label: "全部" },
  { key: "mainboard", label: "大A" },
  { key: "chinext", label: "创业板" },
  { key: "hk", label: "港股" },
  { key: "us", label: "美股" },
];

/**
 * 判断一个规范化代码是否命中市场筛选 key（纯函数，供测试与各页过滤复用）。
 * 未知代码（无法归类）在任何非 all 筛选下不命中（如实显示空，不冒充）。
 */
export function matchesMarketFilter(code, filterKey) {
  if (filterKey === "all") return true;
  const s = String(code ?? "").trim().toUpperCase();
  if (!s) return false;
  if (filterKey === "hk") return s.startsWith("HK");
  if (filterKey === "us") return s.startsWith("US");
  if (filterKey === "chinext") return /^SZ30\d{4}$/.test(s);
  if (filterKey === "mainboard") {
    if (s.startsWith("SH")) return true; // 沪市主板体系（股票 6/ETF 5/9）
    if (/^SZ00\d{4}$/.test(s)) return true; // 深市主板/中小板（00 开头）
    return false; // 创业板 30 / 北交所等不属大A口径
  }
  return false;
}

/**
 * 搜索纯代码归一（PM 口径：输入 000651 无前缀能命中；对齐 normalizeCode 推断）。
 * - 6 位纯数字：0/3 开头=深圳、6 开头=上海、5 开头=SH（ETF）、9 开头=SH（B股）——与
 *   shared/codes.ts normalizeCode 完全一致（不另造）；2/4/8 等其它开头按 normalizeCode
 *   现行口径归深圳（normalizeCode 只分 5/6/9=SH，其余=SZ）。
 * - 纯数字 ≤5 位：港股（补齐 5 位）。
 * - 纯字母 ≤6 位：美股。
 * - 其余（含前缀形态）：返回 null，走既有搜索逻辑（名称/完整代码）。
 * 命中后行为与完整代码输入一致（调用方把返回值当完整代码继续既有搜索/加自选流程）。
 */
export function pureCodeToFull(raw) {
  const s = String(raw ?? "").trim().toUpperCase();
  if (/^\d{6}$/.test(s)) {
    return (/^(5|6|9)/.test(s) ? "SH" : "SZ") + s;
  }
  if (/^\d{1,5}$/.test(s)) return "HK" + s.padStart(5, "0");
  if (/^[A-Z]{1,6}$/.test(s)) return "US" + s;
  return null;
}
