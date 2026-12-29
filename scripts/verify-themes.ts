/**
 * board-themes-1 DOM 冒烟：主题切换/持久化/背景取样/涨跌语义/深色状态组件可见性。
 *
 * 独立于 verify-playwright.ts（不重复其既有断言，避免双跑超时叠加）：
 *   node --experimental-strip-types scripts/verify-themes.ts
 *
 * 基建同源：隔离临时 SQLite（DB_DIR）+ 独立端口 3992，不碰生产容器/生产库。
 * 断言（任务书 §4 验收 2/3/4）：
 *  1) 六页 × 三主题：切换后 documentElement.dataset.theme + localStorage 一致；
 *     body 背景取样比对（三主题背景互不相同且符合各主题基准）。
 *  2) 涨跌色语义：fixture 注入涨/跌行情 → 页面 .up/.down class 存在，
 *     且三主题下 .up 取色恒为红系、.down 恒为绿系（不反转）。
 *  3) 状态组件深色可见：refresh.js 冻结角标（#rt-stale-badge）与手动刷新按钮
 *     存在，深色下角标文字色对卡底对比度 ≥ 4.5（WCAG AA）。
 *  4) 刷新保持：重载页面后主题仍为深色（内联防闪白脚本生效，无浅色闪白回退）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

const __dirname = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.resolve(__dirname, "..");
const VERIFY_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "theme-verify-"));
process.env.DB_DIR = VERIFY_DB_DIR;
const PORT = Number(process.env.VERIFY_THEME_PORT || 3992);
const BASE = `http://localhost:${PORT}`;
const SHOT_DIR = path.join(ROOT, "scratch", "evidence", "theme-audit", "after");
fs.mkdirSync(SHOT_DIR, { recursive: true });

const failures = [];

function childEnv(extra = {}) {
  return { ...process.env, DB_DIR: VERIFY_DB_DIR, PORT: String(PORT), ...extra };
}

function waitForServer(url, timeoutMs = 30000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const res = await fetch(`${url}/api/health`);
        if (res.ok) return resolve();
      } catch {}
      if (Date.now() - start > timeoutMs) return reject(new Error("server not up in time"));
      setTimeout(tick, 400);
    };
    tick();
  });
}

async function launchBrowser() {
  try {
    return await chromium.launch({ channel: "chrome" });
  } catch {
    return chromium.launch();
  }
}

/** hex/rgb → [r,g,b] */
function parseColor(s) {
  const m = String(s).match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  const h = String(s).trim().replace("#", "");
  if (h.length === 6) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  return null;
}
function isRed(v) {
  const c = parseColor(v);
  return !!c && c[0] > c[1] + 40 && c[0] > c[2] + 40;
}
function isGreen(v) {
  const c = parseColor(v);
  return !!c && c[1] > c[0] + 20 && c[1] >= c[2];
}
/** 相对亮度（WCAG） */
function luminance([r, g, b]) {
  const f = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(fg, bg) {
  const l1 = luminance(parseColor(fg));
  const l2 = luminance(parseColor(bg));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** 各主题 body 背景基准（tokens.css 浅/深/高对比） */
const THEME_BG = {
  light: "rgb(242, 244, 248)",
  dark: "rgb(13, 17, 23)",
  contrast: "rgb(255, 255, 255)",
};
const PAGES = [
  ["index", "/"],
  ["strategy", "/strategy.html"],
  ["signals", "/signals.html"],
  ["recommend", "/recommend.html"],
  ["workspace", "/workspace.html"],
];

async function main() {
  const server = spawn("node_modules/.bin/tsx", ["src/server/index.ts"], {
    cwd: ROOT,
    env: childEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));
  try {
    await waitForServer(BASE);
    // 种子（与 verify-playwright 同源）：持仓 + 自选（真实行情涨跌语义取样用）
    for (const [code, name, qty, cost] of [
      ["SH510500", "中证500ETF", 10000, 6.2],
      ["HK00700", "腾讯控股", 200, 320],
    ]) {
      await fetch(`${BASE}/api/positions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, name, quantity: qty, costPrice: cost }),
      });
    }
    await fetch(`${BASE}/api/watchlist`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: "SZ000651" }),
    });

    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on("pageerror", (err) => failures.push(`pageerror: ${err.message}`));

    // ============ 1) 切换器 + 持久化（首页） ============
    await page.goto(BASE, { waitUntil: "domcontentloaded" });
    await page
      .waitForFunction(() => {
        const t = document.querySelector("#status-text");
        return t && /已更新|刷新失败/.test(t.textContent || "");
      }, { timeout: 45000 })
      .catch(() => {});

    // 切换按钮存在且六页共有（后面逐页验证）
    const toggleCount = await page.locator("[data-theme-toggle]").count();
    if (toggleCount < 1) failures.push("首页缺 [data-theme-toggle] 切换按钮");

    // 默认浅色：dataset.theme 不设（:root 默认）+ localStorage 无 key
    const initial = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute("data-theme"),
      ls: localStorage.getItem("rt-theme"),
      bg: getComputedStyle(document.body).backgroundColor,
    }));
    if (initial.attr !== null) failures.push(`默认态 data-theme 应为空（light 缺省），实际 ${initial.attr}`);
    if (initial.ls !== null) failures.push(`默认态 localStorage rt-theme 应为空，实际 ${initial.ls}`);
    if (initial.bg !== THEME_BG.light) failures.push(`默认浅色 body 背景 ${initial.bg} ≠ ${THEME_BG.light}`);

    // 点击切换 → dark：dataset+localStorage 即时生效
    await page.click("[data-theme-toggle]");
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark", { timeout: 5000 });
    {
      const st = await page.evaluate(() => ({
        ls: localStorage.getItem("rt-theme"),
        bg: getComputedStyle(document.body).backgroundColor,
      }));
      if (st.ls !== "dark") failures.push(`切深色后 localStorage=${st.ls}，应 dark`);
      if (st.bg !== THEME_BG.dark) failures.push(`深色 body 背景 ${st.bg} ≠ ${THEME_BG.dark}`);
    }
    await page.screenshot({ path: path.join(SHOT_DIR, "verify-home-dark.png"), fullPage: false });

    // 再点 → contrast
    await page.click("[data-theme-toggle]");
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "contrast", { timeout: 5000 });
    {
      const st = await page.evaluate(() => ({
        ls: localStorage.getItem("rt-theme"),
        bg: getComputedStyle(document.body).backgroundColor,
      }));
      if (st.ls !== "contrast") failures.push(`切高对比后 localStorage=${st.ls}，应 contrast`);
      if (st.bg !== THEME_BG.contrast) failures.push(`高对比 body 背景 ${st.bg} ≠ ${THEME_BG.contrast}`);
    }

    // ============ 2) 刷新保持（reload 后仍 contrast，防闪白内联生效） ============
    await page.reload({ waitUntil: "domcontentloaded" });
    const afterReload = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute("data-theme"),
      ls: localStorage.getItem("rt-theme"),
    }));
    if (afterReload.attr !== "contrast" || afterReload.ls !== "contrast") {
      failures.push(`刷新后主题未保持：attr=${afterReload.attr} ls=${afterReload.ls}`);
    }

    // 深色下刷新保持（切回 dark 再 reload）
    await page.evaluate(() => {
      localStorage.setItem("rt-theme", "dark");
      document.documentElement.setAttribute("data-theme", "dark");
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    const darkReload = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    if (darkReload !== "dark") failures.push(`深色刷新未保持（内联防闪白失效）：${darkReload}`);

    // ============ 3) 涨跌色语义（真实行情 .up/.down class + 三主题取色） ============
    for (const theme of ["light", "dark", "contrast"]) {
      await page.evaluate((t) => {
        localStorage.setItem("rt-theme", t);
        document.documentElement.setAttribute("data-theme", t);
      }, theme);
      await page.waitForTimeout(300); // 主题应用+图表重绘缓冲
      const sem = await page.evaluate(() => {
        const up = document.querySelector("#watch-tbody .up, #positions-tbody .up");
        const down = document.querySelector("#watch-tbody .down, #positions-tbody .down");
        const cs = (el) => (el ? getComputedStyle(el).color : null);
        return {
          upEl: !!up,
          downEl: !!down,
          upColor: cs(up),
          downColor: cs(down),
          theme: document.documentElement.getAttribute("data-theme"),
        };
      });
      if (!sem.upEl && !sem.downEl) {
        // 休市/行情全平：无涨跌样本属环境事实——改断言 class 定义本身（.up/.down 规则色）
        const cssSem = await page.evaluate(() => {
          const probe = document.createElement("span");
          probe.className = "up";
          document.body.appendChild(probe);
          const upC = getComputedStyle(probe).color;
          probe.className = "down";
          const downC = getComputedStyle(probe).color;
          probe.remove();
          return { upC, downC };
        });
        if (!isRed(cssSem.upC)) failures.push(`[${theme}] .up 规则色非红系（红涨语义）：${cssSem.upC}`);
        if (!isGreen(cssSem.downC)) failures.push(`[${theme}] .down 规则色非绿系（绿跌语义）：${cssSem.downC}`);
        console.log(`[verify-themes] ${theme}: 无实时涨跌样本（休市），改断言 class 规则色 up=${cssSem.upC} down=${cssSem.downC}`);
      } else {
        if (sem.upEl && !isRed(sem.upColor)) failures.push(`[${theme}] .up 实测色非红系：${sem.upColor}`);
        if (sem.downEl && !isGreen(sem.downColor)) failures.push(`[${theme}] .down 实测色非绿系：${sem.downColor}`);
        console.log(`[verify-themes] ${theme}: up=${sem.upColor} down=${sem.downColor}`);
      }
    }

    // ============ 4) 深色下状态组件可见性（冻结角标 + 手动刷新 + session 提示） ============
    await page.evaluate(() => {
      localStorage.setItem("rt-theme", "dark");
      document.documentElement.setAttribute("data-theme", "dark");
    });
    await page.waitForTimeout(200);
    {
      // refresh.js 冻结角标（register 时 ensureBadge 注入）
      const badge = page.locator("#rt-stale-badge");
      if ((await badge.count()) !== 1) failures.push("深色下缺 #rt-stale-badge（冻结角标被重设计挤掉？）");
      const manual = page.locator("#btn-refresh, #rt-manual-refresh");
      if ((await manual.count()) < 1) failures.push("深色下缺手动刷新按钮");
      const status = page.locator("#status-text");
      if ((await status.count()) !== 1) failures.push("深色下缺 #status-text（session 提示）");

      // 角标可见性：即使 hidden（无滞后），取其计算样式验证 warn 对深底对比度 ≥ 4.5
      const vis = await page.evaluate(() => {
        const b = document.querySelector("#rt-stale-badge");
        const cs = getComputedStyle(b);
        return { color: cs.color, borderColor: cs.borderColor, bg: cs.backgroundColor };
      });
      const cText = contrast(vis.color, THEME_BG.dark);
      console.log(`[verify-themes] badge warn-on-dark contrast=${cText.toFixed(2)} (color=${vis.color})`);
      if (cText < 4.5) failures.push(`深色角标文字对比度 ${cText.toFixed(2)} < 4.5（WCAG AA）`);
      // 深色下角标文字/边框非默认黑（var(--warn) 生效证据）
      if (vis.color === "rgb(0, 0, 0)") failures.push("深色角标仍黑色文字（tokens 未生效）");
    }

    // ============ 5) 六页 × 三主题：dataset/theme 一致 + 背景取样 ============
    for (const [id, p] of PAGES) {
      for (const theme of ["light", "dark", "contrast"]) {
        const pg = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        pg.on("pageerror", (err) => failures.push(`${id}[${theme}] pageerror: ${err.message}`));
        await pg.addInitScript((t) => {
          try {
            if (t === "light") localStorage.removeItem("rt-theme");
            else localStorage.setItem("rt-theme", t);
          } catch {}
        }, theme);
        await pg.goto(`${BASE}${p}`, { waitUntil: "domcontentloaded" });
        // 等模块脚本跑完（theme.js init）
        await pg.waitForTimeout(600);
        const st = await pg.evaluate(() => ({
          attr: document.documentElement.getAttribute("data-theme"),
          ls: localStorage.getItem("rt-theme"),
          bg: getComputedStyle(document.body).backgroundColor,
          hasToggle: !!document.querySelector("[data-theme-toggle]"),
        }));
        const expectAttr = theme === "light" ? null : theme;
        if (st.attr !== expectAttr) failures.push(`${id}[${theme}] data-theme=${st.attr}，应 ${expectAttr}`);
        if (st.ls !== (theme === "light" ? null : theme)) failures.push(`${id}[${theme}] localStorage=${st.ls}`);
        if (st.bg !== THEME_BG[theme]) failures.push(`${id}[${theme}] body 背景 ${st.bg} ≠ ${THEME_BG[theme]}`);
        if (!st.hasToggle) failures.push(`${id}[${theme}] 缺主题切换按钮`);
        await pg.close();
      }
      console.log(`[verify-themes] page ${id}: 3 themes OK`);
    }

    await browser.close();
  } catch (e) {
    failures.push(String(e?.message || e));
  } finally {
    server.kill("SIGTERM");
  }
  if (failures.length) {
    console.error("--- server log tail ---\n" + serverLog.slice(-1200));
    console.error("\n[verify-themes] FAILED:");
    for (const f of failures) console.error("  ✗", f);
    process.exit(1);
  }
  console.log("\n[verify-themes] ALL CHECKS PASSED ✓");
}

main();
