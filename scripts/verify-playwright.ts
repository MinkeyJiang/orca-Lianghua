/**
 * Playwright verification: boots the real server, seeds demo positions,
 * opens the dashboard, screenshots the page and asserts that the
 * positions table and real quotes (SH510500 / HK00700 / US.AAPL) render.
 *
 *   pnpm verify:playwright
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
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

// Q2（feat/quant-q2-registry）隔离库改造：verify 全部读写走临时目录副本，
// 不再写生产库 data/dashboard.db（SQLite 单一写入方=常驻服务；验证基建
// 不得碰生产数据：positions/watchlist/scan_results/stock_meta/strategies 全隔离）。
// 服务与内联脚本通过 DB_DIR 环境变量 + openDb({file}) 绝对路径指向同一隔离库。
const VERIFY_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "verify-pw-"));
const VERIFY_DB_FILE = path.join(VERIFY_DB_DIR, "dashboard.db");
process.env.DB_DIR = VERIFY_DB_DIR;

/** 服务/子进程统一环境：DB_DIR 指向隔离库目录（db.ts openDb 无参时优先读 DB_DIR），
 * VERIFY_DB_FILE 供内联 tsx -e 脚本 openDb({file}) 直开同一隔离库 */
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, DB_DIR: VERIFY_DB_DIR, VERIFY_DB_FILE, ...extra };
}

// 批3a修复：:3456 为 launchd 常驻看板服务（跑 main），verify 不能抢占/误连 ——
// 默认改用独立端口 3990（可用 VERIFY_PORT 覆盖），种子与断言落在同一进程的同一库上。
const PORT = Number(process.env.VERIFY_PORT || 3990);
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

/** 等待验证端口释放（批2e：涨幅榜验收要换环境重启服务，必须等旧进程退净） */
function waitForServerClosed(port = PORT, timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const leftover = spawnSync("lsof", ["-ti", `:${port}`]);
      const out = (leftover.stdout || "").toString().trim();
      if (leftover.status === 0 && out.length === 0) return resolve();
      if (Date.now() - start > timeoutMs) {
        // 最后手段：杀残留进程（验证环境，非用户数据）
        spawnSync("sh", ["-c", `lsof -ti :${port} | xargs kill -9 2>/dev/null; true`]);
        return resolve();
      }
      setTimeout(tick, 300);
    };
    tick();
  });
}

/**
 * 浏览器网络层「可豁免」error 级资源日志（窄过滤，勿放宽）：
 *  - "503"：侧车降级（批3b约定行为）
 *  - /api/realtime/* 的 404：契约上的可选端点，fe-only 部署态（后端无
 *    /api/realtime/* 路由）属预期；前端 refresh.js 对其静默降级（沿用上一
 *    已知状态/本地启发式，不瘫）。该报错由浏览器网络层发出（页面 JS 无法
 *    抑制），且不伴随任何 pageerror / console.error(JS) —— 故仅豁免「404 +
 *    资源加载文案」这一种形态，JS 逻辑错误仍一律记败。
 */
function isAllowedResourceError(text) {
  const t = String(text || "");
  if (t.includes("503")) return true;
  // 404 资源加载文案（/api/realtime/*，fe-only 部署态预期报错）
  if (t.includes("404") && /Failed to load resource/i.test(t)) return true;
  return false;
}

async function main() {
  console.log("[verify] starting server on", BASE);
  let server = spawn("node_modules/.bin/tsx", ["src/server/index.ts"], {
    cwd: ROOT,
    env: childEnv({ PORT: String(PORT) }),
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
    // 批3a注：随后预占一条当日扫描记录，防止服务启动时的盘后定时扫描
    // （scan_results 当日为空即触发，先删后插）与 fixture 注入竞态清表 ——
    // 侧车日历刷新慢时（~11s）该扫描会晚于 seed 触发，删掉信号行导致信号页断言超时。
    spawnSync(
      "sqlite3",
      [
        VERIFY_DB_FILE, // 隔离库（不写生产 data/dashboard.db）
        "DELETE FROM positions; DELETE FROM watchlist;" +
          "INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES " +
          "(date('now','+8 hours'), 'breakout', 'SH600519', '{\"type\":\"buy\",\"reason\":\"预占扫描位（防启动定时扫描清表）\",\"close\":1520.5}', datetime('now'));",
      ],
      { cwd: ROOT, env: childEnv() },
    );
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
    // K 线渲染显式等待（PM 退回修 1：固定 2500ms 睡眠存在时序竞态——两次 fresh 复跑
    // 曾出现 #kline-chart svg 计数 0 假失败。改为等「元素可见且 SVG 已挂载且子节点数>0」。
    await page
      .waitForFunction(
        () => {
          const chart = document.querySelector("#kline-chart");
          if (!chart) return false;
          const svg = chart.querySelector("svg");
          return svg !== null && svg.childNodes.length > 0;
        },
        { timeout: 30000 },
      )
      .catch(() => {
        // 拉不到数据时显式降级路径：SVG 不渲染属环境事实，此处不判败；
        // 下方断言按当前 DOM 实际计数判定（fail on evidence, not on sleep）。
      });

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
      // 容差 0.5：页面渲染与 API 复读之间行情在动（实时价跳动 ±0.06 常见），
      // 断言目的是抓「再除以 100」级错误（误差百倍），0.5 足够。
      if (Number.isNaN(shown) || Math.abs(shown - expectedPct) > 0.5) {
        failures.push(`${p.code} 盈亏%显示异常：页面 ${displayed}，应约 ${expectedPct.toFixed(2)}%`);
      }
    }

    // 自选表
    const watchText = await page.locator("#watch-tbody").innerText();
    for (const code of ["SZ000651", "USQQQ"]) {
      if (!watchText.includes(code)) failures.push(`自选表缺少 ${code}`);
    }

    // ---- 批2b：信号列表页（signals.html）验收 ----
    // fixture 注入：直接对本地 SQLite 写入 scan_results（真实 scan API 产物结构），
    // 然后打开信号页断言渲染；再查一个无数据日期断言空态。
    // 批2b收尾：注入与断言包进 try/finally —— finally 里按注入的 date + 两个 code
    // 精确删除 fixture 行，不污染常驻看板库（否则信号页显示假信号、定时扫描误判"今天已跑"）。
    // 清理失败必须 push 进 failures 不静默（否则又是假绿）。
    {
      console.log("[verify] signals page checks");
      const scanDate = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      const SCAN_FIXTURE_CODES = ["SH510500", "SH600519"];
      const cleanupScanFixture = () =>
        spawnSync(
          "node_modules/.bin/tsx",
          [
            "-e",
            `
import { openDb, getDb, closeDb } from './src/server/db.ts';
openDb({ file: process.env.VERIFY_DB_FILE });
const db = getDb();
const date = process.argv[1];
const codes = process.argv[2].split(',');
const del = db.prepare(
  "DELETE FROM scan_results WHERE date = ? AND code = ?",
);
const tx = db.transaction(() => {
  for (const c of codes) del.run(date, c);
});
tx();
const left = db
  .prepare(
    "SELECT COUNT(*) AS n FROM scan_results WHERE date = ? AND code IN (?, ?)",
  )
  .get(date, ...codes);
console.log('cleanup-scan-fixture', JSON.stringify(left));
closeDb();
if (left.n !== 0) {
  console.error('cleanup incomplete:', left.n);
  process.exit(1);
}
`,
            scanDate,
            SCAN_FIXTURE_CODES.join(","),
          ],
          { cwd: ROOT, env: childEnv() },
        );
      try {
        const seedScan = spawnSync(
          "node_modules/.bin/tsx",
          [
            "-e",
            `
import { openDb, getDb, closeDb } from './src/server/db.ts';
openDb({ file: process.env.VERIFY_DB_FILE });
const db = getDb();
const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const ins = db.prepare(
  "INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES (?, ?, ?, ?, ?)",
);
const tx = db.transaction(() => {
  ins.run(today, 'ma_cross', 'SH510500', JSON.stringify({ type: 'buy', reason: '均线金叉（MA5 上穿 MA20）', close: 6.68 }), new Date().toISOString());
  ins.run(today, 'breakout', 'SH600519', JSON.stringify({ type: 'buy', reason: '突破20日新高', close: 1520.5 }), new Date().toISOString());
});
tx();
console.log('seeded', today);
closeDb();
`,
          ],
          { cwd: ROOT, env: childEnv() },
        );
        if (seedScan.status !== 0) failures.push(`scan_results fixture 注入失败：${seedScan.stderr?.toString().slice(-300)}`);

        const spage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        spage.on("pageerror", (err) => failures.push(`signals pageerror: ${err.message}`));
        await spage.goto(`${BASE}/signals.html`, { waitUntil: "domcontentloaded" });
        // 等待表格渲染出注入的信号行
        await spage.waitForFunction(
          () => {
            const t = document.querySelector("#signals-tbody");
            return t && t.textContent?.includes("SH510500");
          },
          { timeout: 15000 },
        );
        const sigText = await spage.locator("#signals-table").innerText();
        if (!sigText.includes("SH510500")) failures.push("信号页缺少 SH510500 行");
        if (!sigText.includes("SH600519")) failures.push("信号页缺少 SH600519 行");
        if (!sigText.includes("买入")) failures.push("信号页缺少 买入 徽章");
        if (!sigText.includes("突破20日新高")) failures.push("信号页缺少突破策略标签");
        // 白底风格抽查：body 背景应为浅色（v2.2 白色风格）
        const bg = await spage.evaluate(() => getComputedStyle(document.body).backgroundColor);
        if (!/^rgb\(2(4[0-9]|5[0-5]),/.test(bg)) failures.push(`信号页背景非白底风格：${bg}`);
        // 空态断言：切到无数据的旧日期，应显示空态提示而非虚造数据
        await spage.fill("#scan-date", "2000-01-01");
        await spage.waitForFunction(
          () => {
            const t = document.querySelector("#signals-tbody");
            return t && /暂无扫描信号/.test(t.textContent || "");
          },
          { timeout: 10000 },
        );
        await spage.screenshot({ path: path.join(SHOT_DIR, "signals.png"), fullPage: true });
        console.log("[verify] screenshot saved: scratch/shots/signals.png");

        // 导航互链：首页顶栏应有信号入口；信号页应能返回首页
        const homeNav = await page.locator("nav.page-nav a[href='/signals.html']").count();
        if (homeNav < 1) failures.push("首页顶栏缺少信号页入口");
        const backHome = await spage.locator("nav.page-nav a[href='/']").count();
        if (backHome < 1) failures.push("信号页顶栏缺少返回首页入口");
        await spage.close();
      } finally {
        // 清理注入的 fixture 行（按 date + code 精确删，防误删其他数据）；失败不静默
        const cleanup = cleanupScanFixture();
        if (cleanup.status !== 0) {
          failures.push(
            `scan_results fixture 清理失败（库中残留当日假信号）：${cleanup.stderr?.toString().slice(-300) || `exit ${cleanup.status}`}`,
          );
        } else {
          console.log("[verify] scan_results fixture cleaned:", cleanup.stdout?.toString().trim());
        }
      }
    }

    // 批2d：建议模块 + 推荐页验收（同批2b收尾模式：fixture 注入 → try/finally 精确清理）
    {
      console.log("[verify] advice & recommend page checks");
      const scanDate = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      const ADV_CODES = ["SH600001", "SH600003", "SH600005"];
      const cleanupAdvFixture = () =>
        spawnSync(
          "node_modules/.bin/tsx",
          [
            "-e",
            `
import { openDb, getDb, closeDb } from './src/server/db.ts';
openDb({ file: process.env.VERIFY_DB_FILE });
const db = getDb();
const date = process.argv[1];
const codes = process.argv[2].split(',');
const del = db.prepare("DELETE FROM scan_results WHERE date = ? AND code = ?");
const tx = db.transaction(() => {
  for (const c of codes) del.run(date, c);
  // 建议验收假持仓一并清理（只删验收注入的 SH600001，且仅当名为建议验收股，防误删真实数据）
  db.prepare("DELETE FROM positions WHERE code = 'SH600001' AND name = '建议验收股'").run();
});
tx();
const left = db.prepare("SELECT COUNT(*) AS n FROM scan_results WHERE date = ? AND code IN (?, ?, ?)")
  .get(date, ...codes);
const posLeft = db.prepare("SELECT COUNT(*) AS n FROM positions WHERE code = 'SH600001'").get();
console.log('cleanup-adv-fixture', JSON.stringify({ ...left, pos: posLeft.n }));
closeDb();
if (left.n !== 0 || posLeft.n !== 0) { console.error('cleanup incomplete:', left.n, posLeft.n); process.exit(1); }
`,
            scanDate,
            ADV_CODES.join(","),
          ],
          { cwd: ROOT, env: childEnv() },
        );
      try {
        // fixture：持仓 SH600001（-9% → 卖出）；扫描 buy SH600003（非持仓 → 强买）；breakout buy SH600005（推荐页）
        const seedAdv = spawnSync(
          "node_modules/.bin/tsx",
          [
            "-e",
            `
import { openDb, getDb, closeDb } from './src/server/db.ts';
openDb({ file: process.env.VERIFY_DB_FILE });
const db = getDb();
const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const now = new Date().toISOString();
db.prepare("DELETE FROM positions WHERE code = 'SH600001'").run();
db.prepare("INSERT INTO positions (code, name, quantity, cost_price, buy_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
  .run('SH600001', '建议验收股', 100, 10 / 0.91, '2026-01-01', new Date().toISOString(), new Date().toISOString());
db.prepare("INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES (?, ?, ?, ?, ?)")
  .run(today, 'ma_cross', 'SH600003', JSON.stringify({ type: 'buy', reason: '均线金叉（MA5 上穿 MA20）', close: 12.3 }), new Date().toISOString());
db.prepare("INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES (?, ?, ?, ?, ?)")
  .run(today, 'breakout', 'SH600005', JSON.stringify({ type: 'buy', reason: '突破20日新高', close: 8.8 }), new Date().toISOString());
// T04：出口过 decisionGate——fixture 标的登记有效验证证明（持久通道：decision 表
// policy_id='validation-registry' 行，与 decisionGate.registerValidation 同构），gate 放行
// T04-strict（PM 复检）：行业缺失 → gate 拒；放行样例需行业齐备（stock_meta.sector 临时列）
const hasSectorCol = db.prepare("PRAGMA table_info(stock_meta)").all().some((c) => c.name === 'sector');
if (!hasSectorCol) db.exec("ALTER TABLE stock_meta ADD COLUMN sector TEXT");
db.prepare("INSERT INTO stock_meta (code, name, list_date, is_st, sector) VALUES ('SH600003', '建议验收股B', NULL, 0, '食品饮料') ON CONFLICT(code) DO UPDATE SET name = excluded.name, sector = excluded.sector").run();
db.prepare("INSERT INTO stock_meta (code, name, list_date, is_st, sector) VALUES ('SH600005', '建议验收股C', NULL, 0, '电子') ON CONFLICT(code) DO UPDATE SET name = excluded.name, sector = excluded.sector").run();
const insVal = db.prepare(
  "INSERT INTO decision (signal_id, policy_id, validation_id, risk_flags, allowed, reasons, exit_pending, decided_at, trace_id, source) VALUES (NULL, 'validation-registry', ?, '[]', 1, ?, 0, ?, NULL, 'validation')",
);
insVal.run('val-SH600003-ma_cross-1', JSON.stringify(['验证证明登记：SH600003 / ma_cross / v1']), now);
insVal.run('val-SH600005-breakout-2', JSON.stringify(['验证证明登记：SH600005 / breakout / v1']), now);
console.log('seeded-advice', today, 'validations: SH600003/SH600005');
closeDb();
`,
          ],
          { cwd: ROOT, env: childEnv() },
        );
        if (seedAdv.status !== 0) failures.push(`advice fixture 注入失败：${seedAdv.stderr?.toString().slice(-300)}`);

        // ---- 首页建议模块：重新加载首页（loadAdvice 已在 init 中触发） ----
        await page.goto(BASE, { waitUntil: "domcontentloaded" });
        await page.waitForFunction(
          () => {
            const g = document.querySelector("#adv-grid");
            return g && g.textContent?.includes("SH600001") && g.textContent?.includes("SH600003");
          },
          { timeout: 20000 },
        );
        const advText = await page.locator("#adv-grid").innerText();
        if (!advText.includes("卖出")) failures.push("建议模块缺少 卖出 档（SH600001 -9%）");
        if (!advText.includes("强买")) failures.push("建议模块缺少 强买 档（SH600003 buy 信号）");
        if (!advText.includes("市场风险") || !advText.includes("策略风险")) failures.push("建议卡片缺少固定风险提示模板（市场风险+策略风险）");
        const advSummary = await page.locator("#adv-summary").innerText();
        if (!/强买/.test(advSummary)) failures.push("建议模块缺少四档统计条");
        await page.screenshot({ path: path.join(SHOT_DIR, "advice-home.png"), fullPage: false });
        console.log("[verify] screenshot saved: scratch/shots/advice-home.png");

        // ---- 推荐页（recommend.html） ----
        const rpage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        rpage.on("pageerror", (err) => failures.push(`recommend pageerror: ${err.message}`));
        await rpage.goto(`${BASE}/recommend.html`, { waitUntil: "domcontentloaded" });
        await rpage.waitForFunction(
          () => {
            const b = document.querySelector("#rec-body");
            return b && b.textContent?.includes("SH600005");
          },
          { timeout: 20000 },
        );
        const recText = await rpage.locator("#rec-body").innerText();
        if (!recText.includes("突破20日新高")) failures.push("推荐页缺少突破策略分组");
        if (!recText.includes("SH600003")) failures.push("推荐页缺少 ma_cross 买入信号股");
        const statTotal = await rpage.locator("#stat-total").innerText();
        if (Number(statTotal) < 2) failures.push(`推荐页统计条总数异常：${statTotal} < 2`);
        // 推荐页顶栏导航互链
        const navSig = await rpage.locator("nav.page-nav a[href='/signals.html']").count();
        if (navSig < 1) failures.push("推荐页缺少信号页导航入口");
        await rpage.screenshot({ path: path.join(SHOT_DIR, "recommend.png"), fullPage: true });
        console.log("[verify] screenshot saved: scratch/shots/recommend.png");

        // ---- 推荐页空态（旧日期无 scan_results）----
        await rpage.fill("#rec-date", "2000-01-01");
        await rpage.waitForFunction(
          () => {
            const b = document.querySelector("#rec-body");
            return b && /暂无买入信号/.test(b.textContent || "");
          },
          { timeout: 10000 },
        );
        await rpage.close();
      } finally {
        const cleanup = cleanupAdvFixture();
        if (cleanup.status !== 0) {
          failures.push(
            `advice fixture 清理失败（库中残留当日假信号/假持仓）：${cleanup.stderr?.toString().slice(-300) || `exit ${cleanup.status}`}`,
          );
        } else {
          console.log("[verify] advice fixture cleaned:", cleanup.stdout?.toString().trim());
        }
      }
    }

    // 批2e：N3 实时涨幅榜 + N4 异动流验收（首页卡片）
    // 1) 真实侧车多半不通（push2.eastmoney 断连/未启动）：断言降级态 —— 卡片显示“实时数据不可用”且不虚造数据。
    // 2) fixture 注入：起一个本地 stub 侧车（AKSHARE_BASE_URL 指向它），重开页面断言 Top10 真实渲染；try/finally 收尾。
    {
      console.log("[verify] spot rank & anomaly card checks");
      // --- 1) 降级态（侧车不可达：指到无监听端口） ---
      {
        const savedBase = process.env.AKSHARE_BASE_URL;
        process.env.AKSHARE_BASE_URL = "http://127.0.0.1:3499"; // 无服务的端口
        server.kill("SIGTERM");
        await waitForServerClosed();
        const server2 = spawn("node_modules/.bin/tsx", ["src/server/index.ts"], {
          cwd: ROOT,
          env: childEnv({ PORT: String(PORT) }),
          stdio: ["ignore", "pipe", "pipe"],
        });
        server2.stdout.on("data", (d) => (serverLog += d));
        server2.stderr.on("data", (d) => (serverLog += d));
        try {
          await waitForServer(BASE);
          await page.goto(BASE, { waitUntil: "domcontentloaded" });
          await page.waitForFunction(
            () => {
              const t = document.querySelector("#spot-rank-tbody");
              return t && /实时数据不可用/.test(t.textContent || "");
            },
            { timeout: 20000 },
          );
          console.log("[verify] spot rank degrade state OK (实时数据不可用)");
          const spotText = await page.locator("#spot-rank-card").innerText();
          if (/SH6|SZ0|BJ8/.test(spotText)) failures.push("降级态不应渲染任何股票行（虚造数据）");
          await page.screenshot({ path: path.join(SHOT_DIR, "spot-rank-degraded.png"), fullPage: false });
        } finally {
          if (savedBase === undefined) delete process.env.AKSHARE_BASE_URL;
          else process.env.AKSHARE_BASE_URL = savedBase;
          server2.kill("SIGTERM");
          await waitForServerClosed();
        }
      }

      // --- 2) fixture 注入：本地 stub 侧车返回合成快照 → 首页涨幅榜真实渲染 + 异动流事件 ---
      {
        const stubServer = http.createServer((req, res) => {
          const url = new URL(req.url || "/", "http://localhost");
          if (url.pathname === "/spot") {
            const stocks = [
              { code: "SH600001", name: "验收一号", price: 12.34, pct_chg: 7.8, volume: 123456, amount: 12345678 },
              { code: "SZ000002", name: "验收二号", price: 5.67, pct_chg: 5.1, volume: 654321, amount: 5000000 },
              { code: "SH600519", name: "验收三号", price: 1520.5, pct_chg: 3.3, volume: 999, amount: 88888 },
            ];
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: true, data: { count: stocks.length, stocks, fetched_at: new Date().toISOString() }, schema_version: 1, fetched_at: new Date().toISOString() }));
            return;
          }
          res.statusCode = 404;
          res.end(JSON.stringify({ ok: false, degraded: true, reason: "not found" }));
        });
        await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
        const stubPort = (stubServer.address() as { port: number }).port;
        const savedBase = process.env.AKSHARE_BASE_URL;
        process.env.AKSHARE_BASE_URL = `http://127.0.0.1:${stubPort}`;
        const server3 = spawn("node_modules/.bin/tsx", ["src/server/index.ts"], {
          cwd: ROOT,
          env: childEnv({ PORT: String(PORT) }),
          stdio: ["ignore", "pipe", "pipe"],
        });
        server3.stdout.on("data", (d) => (serverLog += d));
        server3.stderr.on("data", (d) => (serverLog += d));
        try {
          await waitForServer(BASE);
          await page.goto(BASE, { waitUntil: "domcontentloaded" });
          await page.waitForFunction(
            () => {
              const t = document.querySelector("#spot-rank-tbody");
              return t && t.textContent?.includes("SH600001");
            },
            { timeout: 20000 },
          );
          const spotText = await page.locator("#spot-rank-card").innerText();
          if (!spotText.includes("SH600001")) failures.push("涨幅榜缺少 SH600001");
          if (!spotText.includes("验收一号")) failures.push("涨幅榜缺少名称 验收一号");
          if (!spotText.includes("SZ000002")) failures.push("涨幅榜缺少 SZ000002");
          // 降序断言：SH600001 (7.8) 应在 SZ000002 (5.1) 之前
          const idx1 = spotText.indexOf("SH600001");
          const idx2 = spotText.indexOf("SZ000002");
          if (!(idx1 >= 0 && idx2 > idx1)) failures.push("涨幅榜排序异常：7.8% 应排在 5.1% 之前");
          await page.screenshot({ path: path.join(SHOT_DIR, "spot-rank.png"), fullPage: false });
          console.log("[verify] screenshot saved: scratch/shots/spot-rank.png");
        } finally {
          if (savedBase === undefined) delete process.env.AKSHARE_BASE_URL;
          else process.env.AKSHARE_BASE_URL = savedBase;
          server3.kill("SIGTERM");
          await waitForServerClosed();
          stubServer.close();
        }
      }

      // --- 3) 恢复主服务（后续 K线/汇总断言仍用它） ---
      server = spawn("node_modules/.bin/tsx", ["src/server/index.ts"], {
        cwd: ROOT,
        env: childEnv({ PORT: String(PORT) }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      server.stdout.on("data", (d) => (serverLog += d));
      server.stderr.on("data", (d) => (serverLog += d));
      await waitForServer(BASE);
      // 重新加载首页：涨幅榜验收换了服务端环境，K线/汇总断言必须在恢复后的主服务上重取
      // （否则页面还停在 stub 服务会话状态，日K不拉数据 → 无 SVG 假失败）。
      await page.goto(BASE, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(
        () => {
          const t = document.querySelector("#status-text");
          return t && /已更新|刷新失败/.test(t.textContent || "");
        },
        { timeout: 45000 },
      );
      // K 线渲染显式等待（同上，PM 退回修 1）：等 SVG 挂载而非固定睡眠
      await page
        .waitForFunction(
          () => {
            const chart = document.querySelector("#kline-chart");
            if (!chart) return false;
            const svg = chart.querySelector("svg");
            return svg !== null && svg.childNodes.length > 0;
          },
          { timeout: 30000 },
        )
        .catch(() => {
          // 降级路径同上：SVG 不渲染属环境事实，由下方断言按实际 DOM 判定
        });
      console.log("[verify] spot/anomaly checks done, main server restored + homepage reloaded");
    }

    // 批3a：M7 风控规则引擎验收（首页风控规则设置卡片：渲染6条规则/编辑保存/生效阈值回显/API生效）
    {
      console.log("[verify] risk rules card checks");
      // 前置重置（防上次中断残留）：删 single_position 行 → 回退 seed 默认 maxPct=30
      const resetRule = () =>
        spawnSync(
          "node_modules/.bin/tsx",
          [
            "-e",
            `
import { openDb, getDb, closeDb } from './src/server/db.ts';
openDb({ file: process.env.VERIFY_DB_FILE });
getDb().prepare("DELETE FROM risk_rules WHERE name = 'single_position'").run();
closeDb();
console.log('risk rule single_position reset to default');
`,
          ],
          { cwd: ROOT, env: childEnv() },
        );
      if (resetRule().status !== 0) failures.push("风控规则前置重置失败");

      try {
        // 1) 卡片渲染：≥6 条规则行，名称齐全
        await page.waitForFunction(
          () => {
            const b = document.querySelector("#risk-rules-body");
            return b && b.querySelectorAll(".risk-rule-row").length >= 6;
          },
          { timeout: 15000 },
        );
        const ruleText = await page.locator("#risk-rules-body").innerText();
        for (const label of ["月交易次数上限", "板块暴露上限", "单票仓位上限", "异动：拉升阈值", "异动：放量量比", "异动：封板/开板阈值"]) {
          if (!ruleText.includes(label)) failures.push(`风控卡片缺少规则：${label}`);
        }
        // 当前生效阈值展示（默认与批2e一致：量比≥2；input value 不进 innerText，用 locator 读值）
        const volVal = await page.locator('[data-rule-row="anomaly_volume"] input[data-key="volumeRatio"]').inputValue();
        if (Number(volVal) !== 2) failures.push(`放量规则未显示生效阈值 量比≥2（实际 ${volVal}）`);

        // 2) 编辑并保存：单票仓位上限 30 → 35 → toast + 回显 35
        const spRow = page.locator('[data-rule-row="single_position"]');
        await spRow.locator('input[data-key="maxPct"]').fill("35");
        await spRow.locator("[data-save-rule]").click();
        await page.waitForFunction(() => /风控规则已保存/.test(document.querySelector("#toast")?.textContent || ""), { timeout: 8000 });
        await page.waitForFunction(
          () => (document.querySelector('[data-rule-row="single_position"] input[data-key="maxPct"]') as HTMLInputElement | null)?.value === "35",
          { timeout: 8000 },
        );

        // 3) 后端确实生效（API 复读）
        const rr = await fetch(`${BASE}/api/risk/rules`);
        const rb = (await rr.json()) as { rules: { name: string; params: Record<string, number> }[] };
        const spApi = rb.rules.find((r) => r.name === "single_position");
        if (!spApi || spApi.params.maxPct !== 35) failures.push(`风控规则保存后 API 未生效：${JSON.stringify(spApi)}`);

        await page.screenshot({ path: path.join(SHOT_DIR, "risk-rules.png"), fullPage: false });
        console.log("[verify] screenshot saved: scratch/shots/risk-rules.png");
      } finally {
        const restore = resetRule();
        if (restore.status !== 0) failures.push("风控规则恢复默认失败（库中残留 maxPct=35）");
        else console.log("[verify] risk rule single_position restored to default (30)");
      }
    }

    // 批2b：K线切换前先做信号页检查（信号页注入会改 data/dashboard.db，放在首页断言后无影响）

    // ---- 批3b：M9 信号跟踪验收（跟踪中徽章 + T+1/T+5 回填收益渲染，不虚造） ----
    {
      console.log("[verify] signal tracker checks");
      const scanDate = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      const TRACK_CODES = ["SH510500", "SH600519"];
      const cleanupTrackerFixture = () =>
        spawnSync(
          "node_modules/.bin/tsx",
          [
            "-e",
            `
import { openDb, getDb, closeDb } from './src/server/db.ts';
openDb({ file: process.env.VERIFY_DB_FILE });
const db = getDb();
const date = process.argv[1];
const codes = process.argv[2].split(',');
const tx = db.transaction(() => {
  for (const c of codes) {
    db.prepare("DELETE FROM signal_tracker WHERE signal_date = ? AND code = ?").run(date, c);
    // 信号页验收块已清理过 scan_results；这里再删一次防本块 seed 残留
    db.prepare("DELETE FROM scan_results WHERE date = ? AND code = ? AND strategy IN ('ma_cross', 'breakout')").run(date, c);
  }
});
tx();
const leftT = db.prepare("SELECT COUNT(*) AS n FROM signal_tracker WHERE signal_date = ? AND code IN (?, ?)").get(date, ...codes);
const leftS = db.prepare("SELECT COUNT(*) AS n FROM scan_results WHERE date = ? AND code IN (?, ?)").get(date, ...codes);
console.log('cleanup-tracker-fixture', JSON.stringify({ tracker: leftT.n, scan: leftS.n }));
closeDb();
if (leftT.n !== 0 || leftS.n !== 0) { console.error('cleanup incomplete:', leftT.n, leftS.n); process.exit(1); }
`,
            scanDate,
            TRACK_CODES.join(","),
          ],
          { cwd: ROOT, env: childEnv() },
        );
      try {
        // fixture：信号页行（scan_results）+ 跟踪行（signal_tracker）成对注入：
        // 前面信号页验收块的 finally 已清理过当日 scan_results，信号页此处会空表，
        // 所以本块自带 scan_results seed（跟踪徽章挂在信号行上渲染）。
        // SH510500 跟踪中（无回填）；SH600519 已回填 T+1/T+5（正收益）。
        const seedTracker = spawnSync(
          "node_modules/.bin/tsx",
          [
            "-e",
            `
import { openDb, getDb, closeDb } from './src/server/db.ts';
openDb({ file: process.env.VERIFY_DB_FILE });
const db = getDb();
const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const now = new Date().toISOString();
const insScan = db.prepare("INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES (?, ?, ?, ?, ?)");
const insTrack = db.prepare(
  "INSERT OR IGNORE INTO signal_tracker (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing, risk_downgraded, status, t1_return, t1_date, t5_return, t5_date, created_at, updated_at) VALUES (@code, @strategy, @date, 'buy', @tp, @miss, @dg, @status, @t1, @t1d, @t5, @t5d, @cat, @uat)",
);
const tx = db.transaction(() => {
  insScan.run(today, 'ma_cross', 'SH510500', JSON.stringify({ type: 'buy', reason: '均线金叉（MA5 上穿 MA20）', close: 6.68 }), now);
  insScan.run(today, 'breakout', 'SH600519', JSON.stringify({ type: 'buy', reason: '突破20日新高', close: 1520.5 }), now);
  // 具名参数（位置参数在字面量 'buy' 混用时极易错位）：SH510500 tracking；SH600519 done 且 t5_date=null（不虚造）
  insTrack.run({ code: 'SH510500', strategy: 'ma_cross', date: today, tp: 6.68, miss: 0, dg: 0, status: 'tracking', t1: null, t1d: null, t5: null, t5d: null, cat: now, uat: now });
  insTrack.run({ code: 'SH600519', strategy: 'breakout', date: today, tp: 1520.5, miss: 0, dg: 0, status: 'done', t1: 2.31, t1d: today, t5: 5.12, t5d: null, cat: now, uat: now });
});
tx();
console.log('seeded-tracker', today);
closeDb();
`,
          ],
          { cwd: ROOT, env: childEnv() },
        );
        if (seedTracker.status !== 0) failures.push(`signal_tracker fixture 注入失败：${seedTracker.stderr?.toString().slice(-300)}`);

        const tpage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        tpage.on("pageerror", (err) => failures.push(`tracker pageerror: ${err.message}`));
        tpage.on("console", (m) => {
          const txt = m.text();
          if (m.type() === "error" && !isAllowedResourceError(txt)) failures.push(`tracker console.error: ${txt.slice(0, 200)}`);
        });

        await tpage.goto(`${BASE}/signals.html`, { waitUntil: "domcontentloaded" });
        // 等待跟踪徽章渲染（跟踪中 = tracking 行；T+1 收益 = done 行）；
        // 注：前面信号页验收块的 finally 已清理当日 scan_results，本块自注入；
        // 若服务端启动定时扫描抢跑（15:30 后首启）会先删后插 scan_results，
        // 但 tracker 行不受影响，徽章仍会渲染 —— 先等 SH510500 行出现（稳定锚点），
        // 再等跟踪徽章，中间给 2s 轮询缓冲。
        await tpage.waitForFunction(
          () => {
            const t = document.querySelector("#signals-tbody");
            return t && t.textContent?.includes("SH510500");
          },
          { timeout: 20000 },
        );
        // 跟踪徽章等待：轮询自检（每 2s 打印 tbody 状态，超时后能看到卡在哪个状态）
        try {
          await tpage.waitForFunction(
            () => {
              const t = document.querySelector("#signals-tbody");
              return t && t.textContent?.includes("跟踪中") && t.textContent?.includes("T+1");
            },
            { timeout: 30000 },
          );
        } catch (e) {
          const stuck = await tpage.locator("#signals-tbody").innerText().catch(() => "<read fail>");
          console.log("[verify] tracker wait stuck, tbody:", JSON.stringify(stuck.slice(0, 600)));
          throw e;
        }
        const trackText = await tpage.locator("#signals-table").innerText();
        if (!trackText.includes("跟踪中")) failures.push("信号页缺少 跟踪中 徽章（tracking 行）");
        if (!trackText.includes("T+1")) failures.push("信号页缺少 T+1/T+5 回填收益（done 行）");
        await tpage.screenshot({ path: path.join(SHOT_DIR, "signals-tracking.png"), fullPage: true });
        console.log("[verify] screenshot saved: scratch/shots/signals-tracking.png");
        await tpage.close();
      } finally {
        const cleanup = cleanupTrackerFixture();
        if (cleanup.status !== 0) {
          failures.push(
            `signal_tracker fixture 清理失败（库中残留假跟踪行）：${cleanup.stderr?.toString().slice(-300) || `exit ${cleanup.status}`}`,
          );
        } else {
          console.log("[verify] signal_tracker fixture cleaned:", cleanup.stdout?.toString().trim());
        }
      }
    }

    // ---- 批3c：M8 盘后推送验收（顶部通知条 → 查看弹层 → 标记已读 → 隐藏） ----
    {
      console.log("[verify] postclose push checks");
      const pushDate = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      const cleanupPushFixture = () =>
        spawnSync(
          "node_modules/.bin/tsx",
          [
            "-e",
            `
import { openDb, getDb, closeDb } from './src/server/db.ts';
openDb({ file: process.env.VERIFY_DB_FILE });
const db = getDb();
const date = process.argv[1];
db.prepare("DELETE FROM push_messages WHERE date = ?").run(date);
const left = db.prepare("SELECT COUNT(*) AS n FROM push_messages WHERE date = ?").get(date);
console.log('cleanup-push-fixture', JSON.stringify({ push: left.n }));
closeDb();
if (left.n !== 0) { console.error('cleanup incomplete:', left.n); process.exit(1); }
`,
            pushDate,
          ],
          { cwd: ROOT, env: childEnv() },
        );
      try {
        // fixture：注入当日未读盘后速递（具名参数；body 含四档/异动/跟踪关键字，供弹层断言）
        const seedPush = spawnSync(
          "node_modules/.bin/tsx",
          [
            "-e",
            `
import { openDb, getDb, closeDb } from './src/server/db.ts';
openDb({ file: process.env.VERIFY_DB_FILE });
const db = getDb();
const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const now = new Date().toISOString();
db.prepare("DELETE FROM push_messages WHERE date = ?").run(today);
db.prepare(
  "INSERT INTO push_messages (date, title, body, sent_at, read) VALUES (@date, @title, @body, @sent, 0)",
).run({
  date: today,
  title: '盘后速递 · ' + today,
  body: [
    '【持仓建议】（信号 2 条）',
    '强买 1 / 持有 0 / 减持 0 / 卖出 0',
    '',
    '强买明细：',
    '- 贵州茅台（SH600519） 均线金叉 [风控触发:single_position]',
    '',
    '【异动摘要】',
    '共 3 条（拉升 2 / 放量 1 / 封板 0 / 开板 0）',
    '',
    '【信号跟踪】',
    '跟踪 2 条（跟踪中 1 / 已完成 1），T+1 已回填 1 条，T+1 胜率 100%。',
  ].join('\\n'),
  sent: now,
});
console.log('seeded-push', today);
closeDb();
`,
          ],
          { cwd: ROOT, env: childEnv() },
        );
        if (seedPush.status !== 0) failures.push(`push_messages fixture 注入失败：${seedPush.stderr?.toString().slice(-300)}`);

        const ppage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        ppage.on("pageerror", (err) => failures.push(`push pageerror: ${err.message}`));
        ppage.on("console", (m) => {
          // 503（侧车降级，批3b约定行为）的资源加载报错不算失败；其余 console.error 记入
          const txt = m.text();
          if (m.type() === "error" && !isAllowedResourceError(txt)) failures.push(`push console.error: ${txt.slice(0, 200)}`);
        });
        await ppage.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
        // 未读 → 顶部通知条展示（标题 + 查看/标记已读/历史推送按钮）
        await ppage.waitForFunction(
          () => {
            const bar = document.querySelector("#push-bar");
            return bar && bar.classList.contains("show") && bar.textContent?.includes("盘后速递");
          },
          { timeout: 30000 },
        );
        console.log("[verify] push bar visible (unread)");
        // 查看 → 弹层全文（四档/异动/跟踪关键字）
        await ppage.click("#btn-push-view");
        await ppage.waitForFunction(
          () => {
            const d = document.querySelector("#push-dialog");
            return d && d.open && document.querySelector("#push-dialog-body")?.textContent?.includes("【异动摘要】");
          },
          { timeout: 15000 },
        );
        const pushBody = await ppage.locator("#push-dialog-body").innerText();
        if (!pushBody.includes("【持仓建议】")) failures.push("盘后速递弹层缺少【持仓建议】节");
        if (!pushBody.includes("【异动摘要】")) failures.push("盘后速递弹层缺少【异动摘要】节");
        if (!pushBody.includes("【信号跟踪】")) failures.push("盘后速递弹层缺少【信号跟踪】节");
        await ppage.screenshot({ path: path.join(SHOT_DIR, "push-dialog.png"), fullPage: false });
        console.log("[verify] screenshot saved: scratch/shots/push-dialog.png");
        // 标记已读 → 通知条隐藏
        await ppage.click("#btn-push-markread");
        await ppage.waitForFunction(() => !document.querySelector("#push-bar")?.classList.contains("show"), {
          timeout: 15000,
        });
        console.log("[verify] push bar hidden after mark-read");
        // 历史推送入口（顶栏常驻按钮，不随通知条隐藏）：先关内容弹层避免拦截点击，
        // 再开历史弹层；列表包含当日条目
        await ppage.click("#btn-push-close");
        await ppage.waitForFunction(() => !document.querySelector("#push-dialog")?.open, { timeout: 10000 });
        await ppage.click("#btn-push-history");
        await ppage.waitForFunction(
          () => {
            const h = document.querySelector("#push-history");
            return h && h.textContent?.includes("盘后速递");
          },
          { timeout: 15000 },
        );
        await ppage.screenshot({ path: path.join(SHOT_DIR, "push-history.png"), fullPage: false });
        console.log("[verify] push history dialog ok");
        await ppage.close();
      } finally {
        const cleanup = cleanupPushFixture();
        if (cleanup.status !== 0) {
          failures.push(
            `push_messages fixture 清理失败（库中残留假推送）：${cleanup.stderr?.toString().slice(-300) || `exit ${cleanup.status}`}`,
          );
        } else {
          console.log("[verify] push_messages fixture cleaned:", cleanup.stdout?.toString().trim());
        }
      }
    }

    // ---- 批3d：N5/M14 量化策略板块页验收（策略卡片/推荐列表/收益小节/空态） ----
    {
      console.log("[verify] strategy board checks");
      const boardDate = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      // 夹具：当日 scan_results（预占扫描位行即 breakout buy，直接利用）+ 补一条 ma_cross 买入 +
      // signal_tracker（ma_cross 已回填 T+1/T+5；breakout 零样本）+ 停用 breakout 验证徽章。
      // 全部走具名参数；清理恢复 strategies.enabled=1。
      const seedBoard = spawnSync(
        "node_modules/.bin/tsx",
        [
          "-e",
          `
import { openDb, getDb, closeDb } from './src/server/db.ts';
openDb({ file: process.env.VERIFY_DB_FILE });
const db = getDb();
const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const now = new Date().toISOString();
db.prepare("INSERT OR REPLACE INTO stock_meta (code, name, list_date, is_st) VALUES ('SH600519', '贵州茅台', NULL, 0)").run();
// T04-strict（PM 复检）：行业缺失 → gate 拒；board 放行样例需行业齐备（stock_meta.sector 临时列）
const hasSectorColB = db.prepare("PRAGMA table_info(stock_meta)").all().some((c) => c.name === 'sector');
if (!hasSectorColB) db.exec("ALTER TABLE stock_meta ADD COLUMN sector TEXT");
db.prepare("UPDATE stock_meta SET sector = '食品饮料' WHERE code = 'SH600519'").run();
const insScan = db.prepare("INSERT INTO scan_results (date, strategy, code, signal_json, created_at) VALUES (@date, @strategy, @code, @json, @now)");
const insTrack = db.prepare(
  "INSERT OR IGNORE INTO signal_tracker (code, strategy, signal_date, signal_type, trigger_price, trigger_price_missing, risk_downgraded, status, t1_return, t1_date, t5_return, t5_date, created_at, updated_at) VALUES (@code, @strategy, @date, 'buy', @tp, 0, 0, @status, @t1, @t1d, @t5, @t5d, @now, @now)",
);
const tx = db.transaction(() => {
  insScan.run({ date: today, strategy: 'ma_cross', code: 'SH600519', json: JSON.stringify({ type: 'buy', reason: '均线金叉（MA5 上穿 MA20）', close: 1520.5 }), now });
  insTrack.run({ code: 'SH600519', strategy: 'ma_cross', date: today, tp: 1520.5, status: 'done', t1: 2.31, t1d: today, t5: 5.12, t5d: null, now });
  // breakout：预占扫描位行已存在（breakout buy），补零样本跟踪行（tracking 无回填）
  insTrack.run({ code: 'SH600519', strategy: 'breakout', date: today, tp: 1520.5, status: 'tracking', t1: null, t1d: null, t5: null, t5d: null, now });
});
tx();
// T04：出口过 decisionGate——board fixture 标的登记有效验证证明（持久通道同上）
const insValB = db.prepare(
  "INSERT INTO decision (signal_id, policy_id, validation_id, risk_flags, allowed, reasons, exit_pending, decided_at, trace_id, source) VALUES (NULL, 'validation-registry', ?, '[]', 1, ?, 0, ?, NULL, 'validation')",
);
insValB.run('val-SH600519-ma_cross-1', JSON.stringify(['验证证明登记：SH600519 / ma_cross / v1']), now);
insValB.run('val-SH600519-breakout-2', JSON.stringify(['验证证明登记：SH600519 / breakout / v1']), now);
console.log('seeded-strategy-board', today, 'validations: SH600519');
closeDb();
`,
        ],
        { cwd: ROOT, env: childEnv() },
      );
      const disableBreakout = spawnSync(
        "node_modules/.bin/tsx",
        [
          "-e",
          `
import { openDb, getDb, closeDb } from './src/server/db.ts';
openDb({ file: process.env.VERIFY_DB_FILE });
getDb().prepare("UPDATE strategies SET enabled = 0 WHERE name = 'breakout'").run();
console.log('breakout disabled');
closeDb();
`,
        ],
        { cwd: ROOT, env: childEnv() },
      );
      const cleanupBoardFixture = () =>
        spawnSync(
          "node_modules/.bin/tsx",
          [
            "-e",
            `
import { openDb, getDb, closeDb } from './src/server/db.ts';
openDb({ file: process.env.VERIFY_DB_FILE });
const db = getDb();
const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const tx = db.transaction(() => {
  // 恢复策略启用状态（验收块停用了 breakout）
  db.prepare("UPDATE strategies SET enabled = 1 WHERE name = 'breakout'").run();
  // 删本块注入的跟踪行；scan_results 只删 ma_cross 注入行（预占扫描位行留给信号页块自己清理）
  db.prepare("DELETE FROM signal_tracker WHERE signal_date = ? AND strategy IN ('ma_cross', 'breakout')").run(today);
  db.prepare("DELETE FROM scan_results WHERE date = ? AND strategy = 'ma_cross'").run(today);
  db.prepare("DELETE FROM stock_meta WHERE code = 'SH600519' AND name = '贵州茅台'").run();
});
tx();
const leftT = db.prepare("SELECT COUNT(*) AS n FROM signal_tracker WHERE signal_date = ?").get(today) as { n: number };
console.log('cleanup-board-fixture', JSON.stringify({ tracker: leftT.n }));
closeDb();
if (leftT.n !== 0) { console.error('cleanup incomplete:', leftT.n); process.exit(1); }
`,
        ],
        { cwd: ROOT, env: childEnv() },
      );
      try {
        if (seedBoard.status !== 0) failures.push(`strategy-board fixture 注入失败：${seedBoard.stderr?.toString().slice(-300)}`);
        if (disableBreakout.status !== 0) failures.push(`strategies 停用注入失败：${disableBreakout.stderr?.toString().slice(-300)}`);

        const bpage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
        bpage.on("pageerror", (err) => failures.push(`board pageerror: ${err.message}`));
        bpage.on("console", (m) => {
          const txt = m.text();
          if (m.type() === "error" && !isAllowedResourceError(txt)) failures.push(`board console.error: ${txt.slice(0, 200)}`);
        });
        await bpage.goto(`${BASE}/strategy.html`, { waitUntil: "domcontentloaded" });
        // 等策略卡片渲染（两策略卡片都出现）
        await bpage.waitForFunction(
          () => document.querySelectorAll(".strategy-card[data-strategy]").length >= 2,
          { timeout: 30000 },
        );
        // ma_cross 卡片：启用徽章 + 推荐列表（贵州茅台）+ 收益小节（胜率/均值已回填）
        const maText = await bpage.locator('[data-strategy="ma_cross"]').innerText();
        if (!maText.includes("已启用")) failures.push("ma_cross 卡片缺少 已启用 徽章");
        if (!maText.includes("贵州茅台")) failures.push("ma_cross 推荐列表缺 stock_meta 名称回显");
        if (!maText.includes("均线金叉")) failures.push("ma_cross 推荐列表缺信号理由");
        if (!maText.includes("T+1 胜率")) failures.push("ma_cross 收益跟踪小节缺失（无 T+1 胜率）");
        // breakout 卡片：停用徽章 + 零样本跟踪（样本不足显式）
        const boText = await bpage.locator('[data-strategy="breakout"]').innerText();
        if (!boText.includes("已停用")) failures.push("breakout 卡片缺少 已停用 徽章");
        if (!boText.includes("样本不足")) failures.push("breakout 零样本未显式标注「样本不足」");
        // 风险提示（advice RISK_NOTE 口径）
        const boardText = await bpage.locator("body").innerText();
        if (!boardText.includes("依据与风险提示")) failures.push("strategy 页缺「依据与风险提示」标注");
        await bpage.screenshot({ path: path.join(SHOT_DIR, "strategy-board.png"), fullPage: true });
        console.log("[verify] screenshot saved: scratch/shots/strategy-board.png");
        await bpage.close();
      } finally {
        const cleanup = cleanupBoardFixture();
        if (cleanup.status !== 0) {
          failures.push(
            `strategy-board fixture 清理失败（库中残留）：${cleanup.stderr?.toString().slice(-300) || `exit ${cleanup.status}`}`,
          );
        } else {
          console.log("[verify] strategy-board fixture cleaned:", cleanup.stdout?.toString().trim());
        }
      }
    }

    // K线 SVG
    const svgCount = await page.locator("#kline-chart svg").count();
    if (svgCount < 1) failures.push("日K线图未渲染（无 SVG）");

    // 汇总
    const sumMv = await page.locator("#sum-mv").innerText();
    console.log("[verify] total market value:", sumMv.replace(/\s+/g, " "));
    if (!/\d/.test(sumMv)) failures.push("总市值未渲染");

    // F2（PM 终审）：独立「现金未核」状态徽章——独立元素、可见、读 A09 availableCash、
    // 不与 #positions-meta 行情缺失文案混排。
    {
      const badge = page.locator("#cash-status-badge");
      if ((await badge.count()) !== 1) {
        failures.push("首页缺独立现金状态元素 #cash-status-badge（F2：PM 口径要求独立 badge/status）");
      } else {
        // A09 availableCash.status=UNKNOWN（无现金账本数据源）→ 徽章可见且文案=现金未核
        await badge.waitFor({ state: "visible", timeout: 10000 });
        const badgeText = (await badge.innerText()).trim();
        if (badgeText !== "现金未核") failures.push(`现金状态徽章文案异常："${badgeText}"，应为「现金未核」（A09 availableCash.status=UNKNOWN）`);
        const badgeClass = await badge.getAttribute("class");
        if (!/cash-badge\s+unknown/.test(badgeClass || "")) failures.push(`现金状态徽章未标注 unknown 状态类："${badgeClass}"`);
        // 独立性：#positions-meta（h2 hint）不得再拼「现金未核」（修复前拼进普通文案）
        const metaText = await page.locator("#positions-meta").innerText();
        if (metaText.includes("现金未核")) failures.push(`现金未核仍与 #positions-meta 行情文案混排（F2 未修复）："${metaText}"`);
        // 数据源一致性：A09 availableCash.status=UNKNOWN ↔ 徽章 unknown 态
        const exp = await (await fetch(`${BASE}/api/v2/exposures`)).json();
        const cashStatus = exp?.data?.availableCash?.status;
        if (cashStatus !== "UNKNOWN") failures.push(`A09 availableCash.status 应为 UNKNOWN，实际 ${cashStatus}`);
        console.log(`[verify] cash badge: "${badgeText}" class=${badgeClass} a09Status=${cashStatus}`);
      }
    }

    await page.screenshot({ path: path.join(SHOT_DIR, "dashboard.png"), fullPage: true });
    console.log("[verify] screenshot saved: scratch/shots/dashboard.png");

    // 打开另一只股票的K线（点击自选表中的 HK00700；若自选无则点持仓表）
    // 批2b注：信号页 fixture 注入后 dashboard.db 里存在历史持仓行，行情抖动偶尔导致
    // 此步 30s 超时（与本次改动无关的既有 flake）；改为失败仅记入 failures，不阻塞后续。
    const klineLink = page.locator('[data-kline="HK00700"]').first();
    try {
      await klineLink.click({ timeout: 15000 });
      await page.waitForFunction(
        () => document.querySelector("#kline-title")?.textContent?.includes("HK00700"),
        { timeout: 30000 },
      );
    } catch (e) {
      failures.push(`HK00700 K线切换超时（既有 flake）：${(e as Error).message.slice(0, 80)}`);
    }
    // 截图前显式等待 SVG（PM 退回修 1）：HK00700 切换已 waitForFunction 标题，
    // 再等 SVG 挂载且有子节点，消除固定 1500ms 睡眠的时序假设
    await page
      .waitForFunction(
        () => {
          const chart = document.querySelector("#kline-chart");
          if (!chart) return false;
          const svg = chart.querySelector("svg");
          return svg !== null && svg.childNodes.length > 0;
        },
        { timeout: 30000 },
      )
      .catch(() => {
        // 降级路径同上
      });
    await page.screenshot({ path: path.join(SHOT_DIR, "kline-hk00700.png"), fullPage: false });
    console.log("[verify] screenshot saved: scratch/shots/kline-hk00700.png");

    // ---------- S1-T11：工作台（/workspace.html）—— 聚合页渲染 + 密度偏好 + 窄屏 360px ----------
    {
      const wpage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      wpage.on("pageerror", (err) => failures.push(`workspace pageerror: ${err.message}`));
      try {
        // 旧页导航补链（C11 回归兼容）：四旧页均可点「工作台」
        for (const p of ["signals.html", "recommend.html", "strategy.html", ""]) {
          const np = await browser.newPage();
          await np.goto(`${BASE}/${p}`, { waitUntil: "domcontentloaded" });
          const hasLink = (await np.locator('nav.page-nav a[href="/workspace.html"]').count()) >= 1;
          if (!hasLink) failures.push(`${p || "index"} 页导航缺「工作台」链接（T11 回归兼容）`);
          await np.close();
        }

        await wpage.goto(`${BASE}/workspace.html`, { waitUntil: "domcontentloaded" });
        // 聚合响应回来后每模块一卡（10 模块卡片全渲染）
        await wpage.waitForFunction(
          () => document.querySelectorAll("#ws-grid .ws-card").length >= 10,
          { timeout: 30000 },
        );
        // 每卡都带 moduleState 标注（正常/降级/不可用）
        const stateBadges = await wpage.locator("#ws-grid .ws-card .ws-state").count();
        if (stateBadges < 10) failures.push(`workspace 模块卡缺状态徽章（仅 ${stateBadges} 个）`);
        // 观察入口卡（T12 入口）：计数 + 明细链接（空库为降级空态，属预期展示）
        const obsCard = wpage.locator('.ws-card[data-module="observation"]');
        if ((await obsCard.count()) !== 1) failures.push("workspace 缺观察入口卡（T12）");
        const obsText = await obsCard.innerText();
        if (!obsText.includes("暂无观察条件") && !obsText.includes("观察明细")) {
          failures.push(`观察入口卡空态文案缺失（实际：${obsText.slice(0, 60)}）`);
        }
        // C11 场景（PM 复检批2 修复①）：ok 模块必须渲染数据内容（不空转）——
        // 种子自选（SZ000651/USQQQ/USDJI，脚本头部已 POST /api/watchlist）使 watchlist ok，
        // 断言其卡片 ws-body 渲染出种子行内容；渲染断裂（卡片只有状态/原因无内容）时此处红。
        const wlCard = wpage.locator('.ws-card[data-module="watchlist"]');
        const wlState = await wlCard.getAttribute("data-state");
        if (wlState === "ok") {
          const wlBody = await wlCard.locator(".ws-body").innerText();
          if (!wlBody.includes("SZ000651")) {
            failures.push(`ok 模块卡片内容空转（watchlist ok 但未渲染种子行 SZ000651，实际：${wlBody.slice(0, 60)}）`);
          }
        } else {
          failures.push(`种子自选后 watchlist 应为 ok（实际 ${wlState}，夹具/渲染断裂）`);
        }
        // 密度切换：cozy → compact（PATCH /api/v2/preferences 持久化）→ GET 回读一致
        await wpage.selectOption("#density-select", "compact");
        // 显式等待（PM 退回修 1 同型点）：body class 应用后再读，不依赖固定睡眠
        await wpage
          .waitForFunction(() => document.body.className.includes("density-compact"), { timeout: 10000 })
          .catch(() => {});
        const bodyClass = await wpage.evaluate(() => document.body.className);
        if (!bodyClass.includes("density-compact")) failures.push("密度切换未应用 body class");
        const pref = await (await fetch(`${BASE}/api/v2/preferences`)).json();
        if (pref?.data?.preferences?.density !== "compact") {
          failures.push(`密度偏好未持久化（GET 回读=${pref?.data?.preferences?.density}）`);
        }
        await wpage.screenshot({ path: path.join(SHOT_DIR, "workspace.png"), fullPage: true });
        console.log("[verify] screenshot saved: scratch/shots/workspace.png");

        // 窄屏 360px（C11）：无横向滚动 + 焦点可见（focus-visible outline）
        await wpage.setViewportSize({ width: 360, height: 800 });
        // 显式等待（同型点）：视口变更后的重排不依赖固定睡眠；rAF 两帧即重排完成
        await wpage.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            ),
        );
        const scrollW = await wpage.evaluate(() => document.documentElement.scrollWidth);
        if (scrollW > 360) failures.push(`360px 窄屏横向溢出（scrollWidth=${scrollW} > 360）`);
        await wpage.keyboard.press("Tab");
        const focused = await wpage.evaluate(() => {
          const el = document.activeElement;
          if (!el) return false;
          const st = getComputedStyle(el);
          return st.outlineStyle !== "none" && parseFloat(st.outlineWidth) > 0;
        });
        if (!focused) failures.push("键盘 Tab 后焦点样式不可见（focus-visible 缺失）");
        await wpage.screenshot({ path: path.join(SHOT_DIR, "workspace-360.png"), fullPage: false });
        console.log("[verify] screenshot saved: scratch/shots/workspace-360.png");
        // 密度恢复 cozy（不污染后续验证）；显式等待 class 应用后再关页
        await wpage.selectOption("#density-select", "cozy");
        await wpage
          .waitForFunction(() => document.body.className.includes("density-cozy"), { timeout: 10000 })
          .catch(() => {});
        await wpage.close();
      } finally {
        // 页面已关闭；失败已记入 failures
      }
    }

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
