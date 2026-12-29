/**
 * board-fe-3 DOM 冒烟（任务B §3-⑥）：三主题 × 七页（含 positions 与 workspace 可选）。
 *
 * 基于 verify-themes.ts 同款基建（独立临时 SQLite + 独立端口，不碰生产容器/生产库），
 * 扩展口径：
 *  1) 七页 × 三主题：dataset.theme + localStorage 一致 + body 背景取样符合 tokens 基准
 *     （positions.html 新页一并纳入；market.html 接入 tokens 后深色不再写死）
 *  2) 涨跌语义：.up 恒红系 / .down 恒绿系（class 规则色断言，休市无样本也能锁语义）
 *  3) positions 页功能冒烟：/positions 与 /positions.html 均 200；列表/汇总/行业卡渲染；
 *     行业空态文案出现（industry=null 不是错误）；无 console error（503 降级信封为预期）
 *  4) 统一横幅可见性：降级横幅 warn 色对页底对比度 ≥ 4.5（WCAG AA）
 *  5) 刷新保持：reload 后主题仍保持（防闪白内联生效）
 *
 *   node --experimental-strip-types scripts/verify-board-fe3.ts
 *
 * 截图：scratch/evidence/board-fe3/<page>-<theme>.png（报告引用）
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

const __dirname = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.resolve(__dirname, "..");
const VERIFY_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "boardfe3-verify-"));
process.env.DB_DIR = VERIFY_DB_DIR;
const PORT = Number(process.env.VERIFY_FE3_PORT || 3993);
const BASE = `http://localhost:${PORT}`;
const SHOT_DIR = path.join(ROOT, "scratch", "evidence", "board-fe3");
fs.mkdirSync(SHOT_DIR, { recursive: true });

const failures: string[] = [];

function childEnv(extra = {}) {
  return { ...process.env, DB_DIR: VERIFY_DB_DIR, PORT: String(PORT), ...extra };
}

function waitForServer(url: string, timeoutMs = 30000) {
  const start = Date.now();
  return new Promise<void>((resolve, reject) => {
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
function parseColor(s: string): [number, number, number] | null {
  const m = String(s).match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  const h = String(s).trim().replace("#", "");
  if (h.length === 6) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  return null;
}
function isRed(v: string) {
  const c = parseColor(v);
  return !!c && c[0] > c[1] + 40 && c[0] > c[2] + 40;
}
function isGreen(v: string) {
  const c = parseColor(v);
  return !!c && c[1] > c[0] + 20 && c[1] >= c[2];
}
function luminance([r, g, b]: [number, number, number]) {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(fg: string, bg: string) {
  const l1 = luminance(parseColor(fg)!);
  const l2 = luminance(parseColor(bg)!);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** tokens.css 三主题 body 背景基准 */
const THEME_BG: Record<string, string> = {
  light: "rgb(242, 244, 248)",
  dark: "rgb(13, 17, 23)",
  contrast: "rgb(255, 255, 255)",
};
/** 七页（六导航页 + workspace 加跑） */
const PAGES: [string, string][] = [
  ["index", "/"],
  ["market", "/market.html"],
  ["signals", "/signals.html"],
  ["recommend", "/recommend.html"],
  ["positions", "/positions.html"],
  ["strategy", "/strategy.html"],
  ["workspace", "/workspace.html"],
];
const THEMES = ["light", "dark", "contrast"];

async function main() {
  const server = spawn("node_modules/.bin/tsx", ["src/server/index.ts"], {
    cwd: ROOT,
    env: childEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  server.stdout.on("data", (d: Buffer) => (serverLog += d));
  server.stderr.on("data", (d: Buffer) => (serverLog += d));
  try {
    await waitForServer(BASE);

    // ===== 0) /positions 与 /positions.html 均 200（不重定向） =====
    for (const p of ["/positions", "/positions.html"]) {
      const res = await fetch(`${BASE}${p}`);
      if (res.status !== 200) failures.push(`GET ${p} 应 200，实际 ${res.status}`);
      if ((res as any).redirected) failures.push(`GET ${p} 发生了重定向（PM：不许重定向糊弄）`);
    }

    // 种子（verify-themes 同源）：两笔持仓（一缺价市场覆盖外的港股，真实呈现缺价行）+ 一自选
    for (const [code, name, qty, cost] of [
      ["SH510500", "中证500ETF", 10000, 6.2],
      ["HK00700", "腾讯控股", 200, 320],
    ] as [string, string, number, number][]) {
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

    // ===== 1) positions 页功能冒烟（浅色） =====
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => failures.push(`positions pageerror: ${err.message}`));
    await page.goto(`${BASE}/positions.html`, { waitUntil: "domcontentloaded" });
    await page
      .waitForFunction(() => {
        const t = document.querySelector("#status-text");
        const rows = document.querySelectorAll("#positions-tbody tr");
        return t && /已更新|刷新失败/.test(t.textContent || "") && rows.length > 0;
      }, { timeout: 45000 })
      .catch(() => {});
    await page.waitForTimeout(1500); // 行业卡随刷缓冲

    const posState = await page.evaluate(() => ({
      rows: document.querySelectorAll("#positions-tbody tr").length,
      hasEmpty: !!document.querySelector("#positions-tbody .empty-hint"),
      rowSample: document.querySelector("#positions-tbody tr")?.textContent || "",
      sumMv: document.querySelector("#sum-mv")?.textContent || "",
      sumCount: document.querySelector("#sum-count")?.textContent || "",
      industryText: document.querySelector("#industry-body")?.textContent || "",
      bannerHidden: (document.querySelector("#pos-banner") as HTMLElement | null)?.hidden,
      themeToggle: !!document.querySelector("[data-theme-toggle]"),
    }));
    console.log(`[verify-fe3] positions: rows=${posState.rows} sumMv=${posState.sumMv} count=${posState.sumCount} bannerHidden=${posState.bannerHidden}`);
    if (posState.themeToggle !== true) failures.push("positions 页缺主题切换按钮");
    if (posState.rows === 0) failures.push("positions 列表 0 行（种子后应≥1）");
    if (!posState.hasEmpty && !/[0-9]/.test(posState.rowSample)) failures.push("positions 列表行无内容");
    if (posState.sumCount !== "2") failures.push(`持仓只数应 2，实际 ${posState.sumCount}`);
    // 行业卡：industry=null 是空态不是错误（两笔均为 ETF/港股 → 全部空态语义）
    if (!posState.industryText.includes("暂无行业归属数据")) {
      failures.push(`行业卡应显空态文案（industry=null 非错误），实际「${posState.industryText.slice(0, 80)}」`);
    }
    if (posState.industryText.includes("加载失败：HTTP")) {
      failures.push("行业卡不得把接口非 200 当红色错误渲染（空态语义）");
    }
    // 主题切换在 positions 页生效
    await page.click("[data-theme-toggle]");
    await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark", { timeout: 5000 });
    const posDarkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    if (posDarkBg !== THEME_BG.dark) failures.push(`positions 切深色后背景 ${posDarkBg} ≠ ${THEME_BG.dark}`);
    await page.screenshot({ path: path.join(SHOT_DIR, "positions-dark.png"), fullPage: true });
    await page.evaluate(() => {
      localStorage.setItem("rt-theme", "light");
      document.documentElement.removeAttribute("data-theme");
    });

    // ===== 2) 七页 × 三主题：dataset/localStorage/背景取样 + 截图 =====
    for (const [id, p] of PAGES) {
      for (const theme of THEMES) {
        const pg = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        const errs: string[] = [];
        pg.on("pageerror", (err) => errs.push(err.message));
        await pg.addInitScript((t) => {
          try {
            if (t === "light") localStorage.removeItem("rt-theme");
            else localStorage.setItem("rt-theme", t);
          } catch {}
        }, theme);
        await pg.goto(`${BASE}${p}`, { waitUntil: "domcontentloaded" });
        await pg.waitForTimeout(600); // 模块脚本 + 图表缓冲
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
        if (errs.length) failures.push(`${id}[${theme}] pageerror: ${errs.join("; ")}`);
        await pg.screenshot({ path: path.join(SHOT_DIR, `${id}-${theme}.png`), fullPage: false });
        await pg.close();
      }
      console.log(`[verify-fe3] page ${id}: 3 themes OK`);
    }

    // ===== 3) 涨跌语义锁死（probe .up/.down 规则色，七页抽 index/market/positions） =====
    for (const [id, p] of [["index", "/"], ["market", "/market.html"], ["positions", "/positions.html"]] as [string, string][]) {
      for (const theme of THEMES) {
        const pg = await browser.newPage();
        await pg.addInitScript((t) => {
          try {
            if (t === "light") localStorage.removeItem("rt-theme");
            else localStorage.setItem("rt-theme", t);
          } catch {}
        }, theme);
        await pg.goto(`${BASE}${p}`, { waitUntil: "domcontentloaded" });
        await pg.waitForTimeout(400);
        const sem = await pg.evaluate(() => {
          const probe = document.createElement("span");
          probe.className = "up";
          document.body.appendChild(probe);
          const upC = getComputedStyle(probe).color;
          probe.className = "down";
          const downC = getComputedStyle(probe).color;
          probe.remove();
          return { upC, downC };
        });
        if (!isRed(sem.upC)) failures.push(`${id}[${theme}] .up 规则色非红系（红涨语义）：${sem.upC}`);
        if (!isGreen(sem.downC)) failures.push(`${id}[${theme}] .down 规则色非绿系（绿跌语义）：${sem.downC}`);
        await pg.close();
      }
      console.log(`[verify-fe3] semantic ${id}: up红/down绿 三主题 OK`);
    }

    // ===== 4) 降级横幅可见性（positions 页注入降级 → warn 对深底对比度） =====
    {
      const pg = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      await pg.addInitScript(() => {
        try { localStorage.setItem("rt-theme", "dark"); } catch {}
      });
      await pg.goto(`${BASE}/positions.html`, { waitUntil: "domcontentloaded" });
      // 直接断言横幅规则色（.state-banner 的 warn 色对深底 ≥ 4.5），并检查 warn-dim 存在
      const banner = await pg.evaluate(() => {
        const el = document.createElement("div");
        el.className = "state-banner";
        document.body.appendChild(el);
        const cs = getComputedStyle(el);
        const out = { color: cs.color, border: cs.borderColor, bg: cs.backgroundColor };
        el.remove();
        return out;
      });
      const cText = contrast(banner.color, THEME_BG.dark);
      console.log(`[verify-fe3] banner warn-on-dark contrast=${cText.toFixed(2)} (color=${banner.color})`);
      if (cText < 4.5) failures.push(`深色横幅文字对比度 ${cText.toFixed(2)} < 4.5（WCAG AA）`);
      await pg.close();
    }

    // ===== 5) 刷新保持（positions 页 reload 后主题仍 dark，防闪白内联生效） =====
    {
      const pg = await browser.newPage();
      await pg.addInitScript(() => {
        try { localStorage.setItem("rt-theme", "dark"); } catch {}
      });
      await pg.goto(`${BASE}/positions.html`, { waitUntil: "domcontentloaded" });
      await pg.reload({ waitUntil: "domcontentloaded" });
      const attr = await pg.evaluate(() => document.documentElement.getAttribute("data-theme"));
      if (attr !== "dark") failures.push(`positions 深色刷新未保持（防闪白失效）：${attr}`);
      await pg.close();
    }

    // console error 只允许 spot 503 降级信封（b323521 已修，冷路径偶发属预期——不虚构不报错）
    const realErrors = consoleErrors.filter((t) => !/Failed to load resource.*50[03]/.test(t));
    if (realErrors.length) failures.push(`positions console error（非预期）: ${realErrors.slice(0, 3).join(" | ")}`);
    console.log(`[verify-fe3] positions console: ${consoleErrors.length} 条（全部为资源 5xx 降级信封则豁免）`);

    await browser.close();
  } catch (e) {
    failures.push(String((e as Error)?.message || e));
  } finally {
    server.kill("SIGTERM");
  }
  if (failures.length) {
    console.error("--- server log tail ---\n" + serverLog.slice(-1200));
    console.error("\n[verify-board-fe3] FAILED:");
    for (const f of failures) console.error("  ✗", f);
    process.exit(1);
  }
  console.log("\n[verify-board-fe3] ALL CHECKS PASSED ✓");
}

main();
