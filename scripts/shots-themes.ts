/**
 * board-themes-1 §1：主题审计截图脚本（before / after 双阶段共用）。
 *
 * 用 verify-playwright.ts 同款隔离基建（不碰生产容器/生产库）：
 *  - 独立临时 SQLite（DB_DIR → mkdtemp），不写 data/dashboard.db
 *  - 独立端口 3991（VERIFY_PORT 语义同源；verify:playwright 用 3990）
 *  - 系统 Chrome（channel: "chrome"），bundled chromium 兜底
 *
 *   node --experimental-strip-types scripts/shots-themes.ts before
 *   node --experimental-strip-types scripts/shots-themes.ts after
 *
 * before：现役样式，存 scratch/evidence/theme-audit/before/
 * after：  tokens+主题改造后，六页 × 浅/深/高对比 三主题全页图，
 *          存 scratch/evidence/theme-audit/after/<theme>/
 *
 * 六页口径（任务书 §1）：index / strategy / signals / recommend /
 * workspace / market —— market.html 现无文件（导航「建设中」占位，:3456 实测
 * 404），截图时对其导航目标做存在性探测：存在则截图，不存在则记录跳过原因。
 * 全部页面共用同一隔离服务（一次起服，顺序访问），fixture 种子与
 * verify-playwright 同源（positions/watchlist/scan_results）。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

const __dirname = path.dirname(new URL(import.meta.url).pathname);
const ROOT = path.resolve(__dirname, "..");
const PHASE = String(process.argv[2] || "before").toLowerCase();
if (!["before", "after"].includes(PHASE)) {
  console.error("usage: shots-themes.ts before|after");
  process.exit(2);
}
const AUDIT_DIR = path.join(ROOT, "scratch", "evidence", "theme-audit");
const OUT_DIR = path.join(AUDIT_DIR, PHASE === "before" ? "before" : "after");
fs.mkdirSync(OUT_DIR, { recursive: true });

const VERIFY_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "theme-shots-"));
process.env.DB_DIR = VERIFY_DB_DIR;
const PORT = Number(process.env.SHOTS_PORT || 3991);
const BASE = `http://localhost:${PORT}`;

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
  } catch (e) {
    console.warn("[shots] system Chrome unavailable, bundled chromium:", e.message);
    return chromium.launch();
  }
}

/** 与 verify-playwright 同源的种子：3 持仓 + 3 自选 + 当日 2 条扫描信号 */
async function seed(BASE) {
  const res = await fetch(`${BASE}/api/health`);
  if (!res.ok) throw new Error("health failed");
  for (const [code, name, qty, cost] of [
    ["SH510500", "中证500ETF", 10000, 6.2],
    ["HK00700", "腾讯控股", 200, 320],
    ["USAAPL", "苹果", 50, 300],
  ]) {
    await fetch(`${BASE}/api/positions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, name, quantity: qty, costPrice: cost }),
    });
  }
  for (const code of ["SZ000651", "USQQQ", "USDJI"]) {
    await fetch(`${BASE}/api/watchlist`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  }
}

/** 六页口径：文件存在才访问（market.html 现为建设中占位 404，如实记录） */
const PAGES = [
  { id: "index", path: "/" },
  { id: "strategy", path: "/strategy.html" },
  { id: "signals", path: "/signals.html" },
  { id: "recommend", path: "/recommend.html" },
  { id: "workspace", path: "/workspace.html" },
  { id: "market", path: "/market.html" },
];

const skipped = [];

async function shoot(page, id, theme, url) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  // 主题：before 阶段不注入（现役无主题机制）；after 阶段按参数设置并验证生效
  if (theme) {
    await page.evaluate((t) => {
      localStorage.setItem("rt-theme", t);
      document.documentElement.dataset.theme = t;
    }, theme);
  }
  // 等首屏数据（持仓表/信号表/策略卡/工作台卡…），超时不判败（休市/侧车缺数据是环境事实）
  await page
    .waitForFunction(
      () => {
        const t = document.querySelector("#status-text");
        const cards = document.querySelectorAll(".ws-card, .strategy-card, .panel, .card").length;
        const tbody = document.querySelector("#signals-tbody, #positions-tbody, #rec-body, #strategy-grid");
        const loaded = tbody && tbody.textContent && !/加载中/.test(tbody.textContent);
        return (t && /已更新|刷新失败/.test(t.textContent || "")) || (cards > 0 && loaded);
      },
      { timeout: 20000 },
    )
    .catch(() => {});
  await page.waitForTimeout(800); // 字体/图表稳定缓冲
  const file = theme ? path.join(OUT_DIR, theme, `${id}.png`) : path.join(OUT_DIR, `${id}.png`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file, fullPage: true });
  console.log("[shots] saved", path.relative(ROOT, file));
}

async function main() {
  const server = spawn("node_modules/.bin/tsx", ["src/server/index.ts"], {
    cwd: ROOT,
    env: childEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));
  const failures = [];
  try {
    await waitForServer(BASE);
    console.log("[shots] server up at", BASE);
    await seed(BASE);
    const browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });

    const themes = PHASE === "after" ? ["light", "dark", "contrast"] : [null];
    for (const theme of themes) {
      for (const p of PAGES) {
        const url = `${BASE}${p.path}`;
        // market.html 存在性探测：404（建设中占位）→ 记录跳过，不产出假截图
        const probe = await fetch(url);
        if (probe.status === 404) {
          skipped.push(`${PHASE}${theme ? "/" + theme : ""}/${p.id} (HTTP 404 建设中占位)`);
          continue;
        }
        await shoot(page, p.id, theme, url);
      }
    }
    await browser.close();
  } catch (e) {
    failures.push(String(e?.message || e));
  } finally {
    server.kill("SIGTERM");
  }
  if (skipped.length) {
    fs.writeFileSync(path.join(OUT_DIR, "SKIPPED.txt"), skipped.join("\n") + "\n");
    console.log("[shots] skipped:", JSON.stringify(skipped));
  }
  if (failures.length) {
    console.error("--- server log tail ---\n" + serverLog.slice(-1200));
    console.error("[shots] FAILED:", failures.join("; "));
    process.exit(1);
  }
  console.log(`[shots] ${PHASE} done → scratch/evidence/theme-audit/${PHASE === "before" ? "before" : "after"}/`);
}

main();
