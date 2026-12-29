/**
 * board-fe-2：前端功能 API 层集成用例
 * - market.html 存在且可达（五页导航链接口径：/market.html 200）
 * - /api/v2/industry/backfill 降级信封（侧车不可用 → 503 ok:false，不虚构）
 * - /api/v2/industry/breakdown 结构（行业分布 + coverage 如实）
 * 不联网：backfill 的侧车客户端通过环境指向不可达端口触发降级路径。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, closeDb, getDb } from "../src/server/db.ts";
import { createApp } from "../src/server/index.ts";
import { backfillIndustry } from "../src/server/industry.ts";

const PUB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "public");

async function startTestApp() {
  closeDb();
  openDb({ file: ":memory:" });
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const addr = server.address();
  return { server, base: `http://127.0.0.1:${addr.port}` };
}

test("market.html 存在且含热力盯盘要素（导航/筛选/降级重试）", async () => {
  const file = path.join(PUB, "market.html");
  assert.ok(fs.existsSync(file), "market.html 不存在（根因①：页面从未创建）");
  const html = fs.readFileSync(file, "utf8");
  assert.ok(html.includes('href="/market.html"'), "导航缺 market.html 链接");
  assert.ok(html.includes("/market-code.js"), "未复用统一 market-code 纯函数（PM 口径①）");
  assert.ok(html.includes("/api/spot/rank"), "未接 /api/spot/rank");
  assert.ok(html.includes("数据源暂不可用"), "缺降级态文案");
  assert.ok(html.includes("自动重试") || html.includes("后自动重试"), "缺自动重试");
  for (const label of ["全部", "大A", "创业板", "港股", "美股"]) {
    assert.ok(html.includes(label), `市场筛选缺 ${label}（PM 口径②）`);
  }
  // 五页导航同链（根因复核①：全站导航的「热力盯盘」链接指向 /market.html）
  for (const page of ["index.html", "workspace.html", "signals.html", "recommend.html", "strategy.html"]) {
    const p = path.join(PUB, page);
    if (fs.existsSync(p)) {
      assert.ok(fs.readFileSync(p, "utf8").includes('href="/market.html"'), `${page} 导航未链 market.html`);
    }
  }
});

test("API：/market.html 可达（express static）", async () => {
  const { server, base } = await startTestApp();
  try {
    const res = await fetch(`${base}/market.html`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes("热力盯盘"));
    // market-code.js 静态可达
    const res2 = await fetch(`${base}/market-code.js`);
    assert.equal(res2.status, 200);
    assert.ok((await res2.text()).includes("splitCodeDisplay"));
  } finally {
    server.close();
    closeDb();
  }
});

test("API：/api/v2/industry/breakdown 结构与空持仓降级态", async () => {
  const { server, base } = await startTestApp();
  try {
    const res = await fetch(`${base}/api/v2/industry/breakdown`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.rows));
    assert.ok(body.coverage && typeof body.coverage.total === "number");
    assert.ok(typeof body.note === "string" && body.note.includes("A 股"));
  } finally {
    server.close();
    closeDb();
  }
});

test("API：/api/v2/industry/backfill 侧车不可用 → 503 降级信封不虚构", async () => {
  // AKSHARE_BASE_URL 指向不可达端口 → fetchIndustryMap 降级路径
  const prev = process.env.AKSHARE_BASE_URL;
  process.env.AKSHARE_BASE_URL = "http://127.0.0.1:9"; // discard 端口必拒
  try {
    const { server, base } = await startTestApp();
    try {
      const res = await fetch(`${base}/api/v2/industry/backfill`, { method: "POST" });
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.degraded, true);
      assert.ok(typeof body.reason === "string" && body.reason.length > 0);
      assert.equal(body.data, null);
    } finally {
      server.close();
      closeDb();
    }
  } finally {
    if (prev === undefined) delete process.env.AKSHARE_BASE_URL;
    else process.env.AKSHARE_BASE_URL = prev;
  }
});

test("集成：backfill 后 breakdown 显示行业分布（不联网，直调服务函数）", async () => {
  closeDb();
  openDb({ file: ":memory:" });
  try {
    const db = getDb();
    db.prepare(
      `INSERT INTO stock_meta (code, name, list_date, is_st) VALUES ('SH600519', '贵州茅台', NULL, 0)`,
    ).run();
    const r = await backfillIndustry({
      db,
      fetchIndustryMap: async () => ({
        ok: true as const,
        degraded: false as const,
        data: { count: 1, source: "ths-industry-cons", mapping: { SH600519: "酿酒行业" } },
      }),
    });
    assert.equal(r.ok, true);
    assert.equal(r.data!.updated, 1);
    const view = db.prepare(`SELECT industry FROM stock_meta WHERE code='SH600519'`).get() as { industry: string };
    assert.equal(view.industry, "酿酒行业");
  } finally {
    closeDb();
  }
});
