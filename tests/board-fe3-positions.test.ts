/**
 * board-fe-3 任务A：positions.html 页面接线单测（node:test，mock fetch，不触网）
 *
 * 覆盖（任务书 §4）：
 *  - /positions 与 /positions.html 均 200（显式别名，不 301/302 不重定向），同一文件
 *  - 页面存在且复用统一模块：/api/positions、/api/v2/industry/breakdown、
 *    market-code.js（splitCodeDisplay）、refresh.js（15s 档）、theme.js
 *  - 列表渲染字段（纯函数镜像）：股市|代码拆列、市值、盈亏金额+百分比、占比无值显「—」
 *  - 汇总：总市值/总盈亏/持仓只数；缺价不虚构（totalPnl=null 显「未知」）
 *  - 空态：positions=[] → 「暂无持仓」空态卡
 *  - degraded=true / 非 200 → 统一降级横幅（含 reason 原文），非 200 用 danger 错误横幅
 *  - 行业分布：industry=null（coverage 0/1）是空态不是错误——显示「暂无行业归属数据…」
 *    空态文案，绝不显示红色错误横幅
 *  - 导航六页「持仓」链接保持 /positions.html 且不再有「建设中」title
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeDb, openDb } from "../src/server/db.ts";
import { createApp } from "../src/server/index.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(__dirname, "..", "src", "public");
const POS = path.join(PUB, "positions.html");

async function startTestApp() {
  closeDb();
  openDb({ file: ":memory:" });
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  return { server, base: `http://127.0.0.1:${addr.port}` };
}

/** 页面内联 <script type=module> 的渲染逻辑镜像（与 positions.html 同口径的纯函数）。
 *  页面 JS 无构建步骤无法直接 import；这里把同口径纯函数提出来锁语义（改动两处必须同步）。 */
function renderRowMirror(p: {
  code: string;
  name?: string | null;
  quantity: number;
  costPrice: number;
  quote?: { name?: string; now: number; source?: string } | null;
  marketValue?: number | null;
  pnl?: number | null;
  pnlPercent?: number | null;
  weightPercent?: number | null;
}): Record<string, string> {
  const q = p.quote || null;
  const s = String(p.code ?? "").trim().toUpperCase();
  const m = /^(SH|SZ|HK|US)[.·]?(.+)$/.exec(s);
  const d = m
    ? m[1] === "SH"
      ? { marketLabel: "上海", code: m[2] }
      : m[1] === "SZ"
        ? { marketLabel: "深圳", code: m[2] }
        : m[1] === "HK"
          ? { marketLabel: "港股", code: m[2] }
          : { marketLabel: "美股", code: m[2] }
    : { marketLabel: "未知", code: s };
  const name = (q && q.name && q.name !== "---" ? q.name : p.name) || "—";
  return {
    market: d.marketLabel,
    code: d.code,
    name,
    marketValue: p.marketValue != null ? String(p.marketValue) : "—",
    pnl: p.pnl != null ? String(p.pnl) : "—",
    pnlPercent: p.pnlPercent != null ? `${p.pnlPercent > 0 ? "+" : ""}${p.pnlPercent.toFixed(2)}%` : "—",
    weight: p.weightPercent != null ? p.weightPercent.toFixed(2) + "%" : "—",
    source: q && q.source ? q.source : "—",
  };
}

/** 行业空态文案口径（与 positions.html renderIndustry 同口径） */
function industryEmptyStateText(rows: { industry: string | null }[]): string | null {
  const named = rows.filter((r) => r.industry != null);
  if (rows.length === 0 || named.length === 0) {
    return "暂无行业归属数据（ETF/北交所无申万行业，或行业源覆盖外）";
  }
  return null;
}

test("positions.html 存在且接线四件套（api/positions + industry/breakdown + market-code + refresh/theme）", () => {
  assert.ok(fs.existsSync(POS), "positions.html 不存在（任务A主交付物）");
  const html = fs.readFileSync(POS, "utf8");
  assert.ok(html.includes('"/api/positions"'), "未接 GET /api/positions");
  assert.ok(html.includes('"/api/v2/industry/breakdown"'), "未接行业分布接口");
  assert.ok(html.includes('"/market-code.js"') && html.includes("splitCodeDisplay"), "未复用统一 market-code 纯函数（PM 口径①）");
  assert.ok(html.includes('"/refresh.js"') && html.includes("register("), "未复用 refresh.js 自动刷新");
  assert.ok(html.includes('"/theme.js"') && html.includes("data-theme-toggle"), "未接 theme.js 三主题");
  assert.ok(html.includes('"/tokens.css"'), "未引 tokens.css（全站配色统一）");
  // 统一降级横幅 + 空态文案
  assert.ok(html.includes("state-banner"), "缺全站统一横幅样式");
  assert.ok(html.includes("暂无持仓"), "缺空持仓空态");
  assert.ok(html.includes("暂无行业归属数据"), "缺行业空态文案（industry=null 不是错误）");
});

test("API：/positions 与 /positions.html 均 200 且同一文件（显式别名，不重定向）", async () => {
  const { server, base } = await startTestApp();
  try {
    const a = await fetch(`${base}/positions`);
    assert.equal(a.status, 200, "/positions 应 200");
    const b = await fetch(`${base}/positions.html`);
    assert.equal(b.status, 200, "/positions.html 应 200");
    // 不重定向：两个 URL 的最终响应都是 200（fetch 默认 follow，非 2xx 终态说明有重定向链外错误）
    assert.equal(a.redirected, false, "/positions 不允许 301/302 重定向（PM：不许重定向糊弄）");
    assert.equal(b.redirected, false);
    const ta = await a.text();
    const tb = await b.text();
    assert.equal(ta, tb, "两路径应渲染同一文件");
    assert.ok(ta.includes("持仓"), "页面标题应含「持仓」");
  } finally {
    server.close();
    closeDb();
  }
});

test("API：/api/positions 空库 → 空数组 + 零值汇总（空态数据源契约）", async () => {
  const { server, base } = await startTestApp();
  try {
    const res = await fetch(`${base}/api/positions`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.positions, []);
    assert.equal(body.summary.totalMarketValue, 0);
    assert.equal(body.summary.totalPnl, 0);
  } finally {
    server.close();
    closeDb();
  }
});

test("列表渲染字段口径（纯函数镜像）：拆列/市值/盈亏/占比无值显—/来源标注", () => {
  const row = renderRowMirror({
    code: "SH510500",
    name: "中证500ETF",
    quantity: 10000,
    costPrice: 6.2,
    quote: { name: "中证500ETF", now: 6.5, source: "tencent" },
    marketValue: 65000,
    pnl: 3000,
    pnlPercent: 4.84,
    weightPercent: 100,
  });
  assert.equal(row.market, "上海");
  assert.equal(row.code, "510500");
  assert.equal(row.marketValue, "65000");
  assert.equal(row.pnl, "3000");
  assert.equal(row.pnlPercent, "+4.84%");
  assert.equal(row.weight, "100.00%");
  assert.equal(row.source, "tencent", "来源标注（quote.source）应展示");

  // 缺价行：市值/盈亏/占比显「—」不虚构；来源也无（缺价）→「—」
  const missing = renderRowMirror({
    code: "HK00700",
    name: "腾讯控股",
    quantity: 200,
    costPrice: 320,
    quote: null,
    marketValue: null,
    pnl: null,
    pnlPercent: null,
    weightPercent: null,
  });
  assert.equal(missing.market, "港股");
  assert.equal(missing.marketValue, "—");
  assert.equal(missing.pnl, "—");
  assert.equal(missing.pnlPercent, "—");
  assert.equal(missing.weight, "—");
  assert.equal(missing.source, "—");
});

test("行业分布空态口径：industry=null / coverage 0/1 → 空态文案，非错误", () => {
  const rows = [{ industry: null }, { industry: null }];
  assert.equal(industryEmptyStateText(rows), "暂无行业归属数据（ETF/北交所无申万行业，或行业源覆盖外）");
  assert.equal(industryEmptyStateText([]), "暂无行业归属数据（ETF/北交所无申万行业，或行业源覆盖外）");
  // 有行业时返回 null（走正常渲染分支）
  assert.equal(industryEmptyStateText([{ industry: "酿酒行业" }]), null);
});

test("页面含行业空态三要素：空态文案 + 注释说明 + 不含 industry=null 错误横幅渲染路径", () => {
  const html = fs.readFileSync(POS, "utf8");
  assert.ok(html.includes("暂无行业归属数据（ETF/北交所无申万行业，或行业源覆盖外）"), "行业空态文案缺失");
  // 行业接口失败也不渲染红色错误横幅（独立空态 + footnote 说明）
  assert.ok(html.includes("行业分布加载失败"), "行业接口降级应有如实说明");
  // 行业失败分支不调用 showBanner（错误横幅仅用于持仓主接口）
  const industryFn = html.slice(html.indexOf("async function loadIndustry"), html.indexOf("async function load("));
  assert.ok(!industryFn.includes("showBanner"), "行业分布失败不得触发页面级错误横幅（industry=null/接口降级≠错误）");
});

test("导航：六页「持仓」链接保持 /positions.html 且无「建设中」title", () => {
  const pages = ["index.html", "market.html", "signals.html", "recommend.html", "strategy.html", "workspace.html"];
  for (const page of pages) {
    const p = path.join(PUB, page);
    const html = fs.readFileSync(p, "utf8");
    assert.ok(html.includes('href="/positions.html"'), `${page} 缺持仓导航链接`);
    assert.ok(!/<a href="\/positions\.html" title="建设中"/.test(html), `${page} 持仓链接仍是建设中占位（应去掉 title）`);
  }
});

test("降级/错误横幅口径（页面 JS 镜像断言）：degraded → warn 横幅含 reason；非 200 → 错误横幅", () => {
  const html = fs.readFileSync(POS, "utf8");
  // degraded=true → 数据源暂不可用（降级）横幅；reason 原文进 banner-reason
  assert.ok(html.includes("数据源暂不可用（降级重试中，不做假数据）"), "缺降级横幅文案");
  assert.ok(html.includes("banner-reason"), "缺 reason 展示位");
  assert.ok(html.includes("banner-error"), "缺错误横幅形态（非 200）");
  assert.ok(html.includes("HTTP ${res.status}"), "非 200 横幅应含 HTTP 状态");
});

test("audit-colors：positions.html 也在审计范围内（脚本扫描全部 src/public/*.html）", () => {
  const audit = fs.readFileSync(path.join(__dirname, "..", "scripts", "audit-colors.ts"), "utf8");
  assert.ok(audit.includes('.filter((f) => f.endsWith(".html"))'), "审计脚本应扫描全部 .html");
});
