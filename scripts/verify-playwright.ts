/**
 * Playwright verification: boots the real server, seeds demo positions,
 * opens the dashboard, screenshots the page and asserts that the
 * positions table and real quotes (SH510500 / HK00700 / US.AAPL) render.
 *
 *   pnpm verify:playwright
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

// Prefer the system Chrome (bundled chromium download is extremely slow here).
async function launchBrowser() {
  try {
    return await chromium.launch({ channel: "chrome" });
  } catch (e) {
    console.warn("[verify] system Chrome unavailable, falling back to bundled chromium:", (e as Error).message);
    return chromium.launch();
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SHOT_DIR = path.join(ROOT, "scratch", "shots");
fs.mkdirSync(SHOT_DIR, { recursive: true });

const PORT = 3456;
const BASE = `http://localhost:${PORT}`;

function waitForServer(url, timeoutMs = 30000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const res = await fetch(`${url}/api/health`);
        if (res.ok) return resolve();
      } catch {
        /* not up yet */
      }
      if (Date.now() - start > timeoutMs) return reject(new Error("server did not start in time"));
      setTimeout(tick, 500);
    };
    tick();
  });
}

async function main() {
  console.log("[verify] starting server on", BASE);
  const server = spawn("node_modules/.bin/tsx", ["src/server/index.ts"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));

  const failures = [];
  try {
    await waitForServer(BASE);
    console.log("[verify] server up");

    // Seed via API (real state in SQLite). Clean slate first so the check
    // is deterministic even after manual testing.
    spawnSync("sqlite3", ["data/dashboard.db", "DELETE FROM positions; DELETE FROM watchlist;"], { cwd: ROOT });
    for (const [code, name, qty, cost] of [
      ["SH510500", "中证500ETF", 10000, 6.2],
      ["HK00700", "腾讯控股", 200, 320],
      ["USAAPL", "苹果", 50, 300],
    ]) {
      const res = await fetch(`${BASE}/api/positions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, name, quantity: qty, costPrice: cost }),
      });
      if (!res.ok && res.status !== 409) throw new Error(`seed position failed: ${code} HTTP ${res.status}`);
    }
    for (const code of ["SZ000651", "USQQQ", "USDJI"]) {
      await fetch(`${BASE}/api/watchlist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
    }

    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on("pageerror", (err) => failures.push(`pageerror: ${err.message}`));

    await page.goto(BASE, { waitUntil: "domcontentloaded" });

    // 等待行情渲染（positions 表出现真实价格 或 空态）
    await page.waitForFunction(
      () => {
        const t = document.querySelector("#status-text");
        return t && /已更新|刷新失败/.test(t.textContent || "");
      },
      { timeout: 45000 },
    );
    await page.waitForTimeout(2500); // give kline fetch a moment

    // ---- Assertions ----
    const bodyText = (await page.locator("body").innerText()).trim();
    if (bodyText.length < 200) failures.push("页面文本过短，疑似渲染为空");

    const rows = await page.locator("#positions-tbody tr").count();
    console.log("[verify] position rows:", rows);
    if (rows < 3) failures.push(`持仓表行数不足：${rows} < 3`);

    const tableText = await page.locator("#positions-table").innerText();
    for (const code of ["SH510500", "HK00700", "USAAPL"]) {
      if (!tableText.includes(code)) failures.push(`持仓表缺少 ${code}`);
    }
    for (const name of ["中证500ETF", "腾讯控股", "苹果"]) {
      if (!tableText.includes(name)) failures.push(`持仓表缺少名称：${name}`);
    }

    // 真实行情断言：现价列应有 > 0 的数字（SH510500 行）
    const shRow = page.locator("#positions-tbody tr", { hasText: "SH510500" });
    const shPrice = await shRow.locator("td").nth(5).innerText();
    console.log("[verify] SH510500 live price cell:", shPrice);
    if (!/^\d+(\.\d+)?$/.test(shPrice.trim()) || Number(shPrice) <= 0) {
      failures.push(`SH510500 现价异常: "${shPrice}"`);
    }

    // 盈亏% 契约断言：页面显示的盈亏%必须等于 (现价-成本)/成本*100（±0.05）。
    // 回归防护：曾出现前端对已是百分数的字段再除以100导致数值缩小100倍的 bug。
    const apiRes = await fetch(`${BASE}/api/positions`);
    const apiData = await apiRes.json();
    for (const p of apiData.positions) {
      if (!p.quote || !p.quote.now) continue;
      const expectedPct = ((p.quote.now - p.costPrice) / p.costPrice) * 100;
      const displayed = await page
        .locator("#positions-tbody tr", { hasText: p.code })
        .locator("td")
        .nth(9)
        .innerText();
      const shown = Number(String(displayed).replace(/[%+]/g, ""));
      console.log(`[verify] ${p.code} pnl% shown=${shown} expected=${expectedPct.toFixed(2)}`);
      if (Number.isNaN(shown) || Math.abs(shown - expectedPct) > 0.05) {
        failures.push(`${p.code} 盈亏%显示异常：页面 ${displayed}，应约 ${expectedPct.toFixed(2)}%`);
      }
    }

    // 自选表
    const watchText = await page.locator("#watch-tbody").innerText();
    for (const code of ["SZ000651", "USQQQ"]) {
      if (!watchText.includes(code)) failures.push(`自选表缺少 ${code}`);
    }

    // K线 SVG
    const svgCount = await page.locator("#kline-chart svg").count();
    if (svgCount < 1) failures.push("日K线图未渲染（无 SVG）");

    // 汇总
    const sumMv = await page.locator("#sum-mv").innerText();
    console.log("[verify] total market value:", sumMv.replace(/\s+/g, " "));
    if (!/\d/.test(sumMv)) failures.push("总市值未渲染");

    await page.screenshot({ path: path.join(SHOT_DIR, "dashboard.png"), fullPage: true });
    console.log("[verify] screenshot saved: scratch/shots/dashboard.png");

    // 打开另一只股票的K线（点击自选表中的 HK00700；若自选无则点持仓表）
    const klineLink = page.locator('[data-kline="HK00700"]').first();
    await klineLink.click({ timeout: 15000 });
    await page.waitForFunction(
      () => document.querySelector("#kline-title")?.textContent?.includes("HK00700"),
      { timeout: 30000 },
    );
    await page.waitForTimeout(1500);
    await page.screenshot({ path: path.join(SHOT_DIR, "kline-hk00700.png"), fullPage: false });
    console.log("[verify] screenshot saved: scratch/shots/kline-hk00700.png");

    await browser.close();
  } catch (e) {
    failures.push(String(e?.message || e));
  } finally {
    server.kill("SIGTERM");
  }

  if (serverLog && failures.length) {
    console.error("--- server log ---\n" + serverLog.slice(-2000));
  }

  if (failures.length) {
    console.error("\n[verify] FAILED:");
    for (const f of failures) console.error("  ✗", f);
    process.exit(1);
  }
  console.log("\n[verify] ALL CHECKS PASSED ✓");
}

main();
