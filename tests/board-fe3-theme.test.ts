/**
 * board-fe-3 任务B：全站配色终审单测（node:test）
 *
 * 覆盖：
 *  - market.html 主题接线：引 tokens.css + theme.js + 防闪白内联 + data-theme-toggle；
 *    删独立 :root（无页内变量定义组）；热力图取色改 CSS 变量（无 rgba 硬编码）
 *  - recommend/signals/strategy：无页内 --up-dim/--down-dim/--down-strong 重复定义
 *  - index.html：color:#fff 清零（改 var(--on-accent)）
 *  - tokens.css：--on-accent/--warn-dim 三主题各有定义；涨跌语义三主题锁死
 *    （up 恒红系 / down 恒绿系，浅/深/高对比均不反转）
 *  - 六页统一横幅样式：同一组变量（--warn/--warn-dim/--radius-m/--space-4）
 *  - scripts/audit-colors.ts 存在且可执行约定（扫描 7 页、tokens 豁免、0 违规退出 0）
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(__dirname, "..", "src", "public");
const ROOT = path.join(__dirname, "..");

function read(page: string): string {
  return fs.readFileSync(path.join(PUB, page), "utf8");
}

test("market.html 主题接线四件套（tokens.css + theme.js + 防闪白 + 切换按钮）", () => {
  const html = read("market.html");
  assert.ok(html.includes('href="/tokens.css"'), "market.html 未引 tokens.css");
  assert.ok(html.includes('"/theme.js"') && html.includes("initTheme()"), "market.html 未接 theme.js");
  assert.ok(html.includes("data-theme-toggle"), "market.html 缺主题切换按钮");
  assert.ok(html.includes('localStorage.getItem("rt-theme")'), "market.html 缺防闪白内联（读 rt-theme 设 data-theme）");
});

test("market.html 删独立 :root 配色组（无页内 --bg/--panel 十六进制定义）", () => {
  const html = read("market.html");
  // 旧 :root 块（--bg:#0d1117 等 GitHub Dark 写死）必须删除
  assert.ok(!/:root\s*\{[^}]*--bg\s*:/.test(html), "market.html 仍有页内 :root 配色组（应删独立 :root 接 tokens.css）");
  assert.ok(!/--panel\s*:\s*#/.test(html), "market.html 仍有页内 --panel 硬编码定义");
});

test("market.html 热力图取色改 CSS 变量（JS 无 rgba 硬编码涨跌色）", () => {
  const html = read("market.html");
  assert.ok(html.includes('getPropertyValue("--up")'), "热力图未从 CSS 变量取 --up");
  assert.ok(html.includes('getPropertyValue("--down")'), "热力图未从 CSS 变量取 --down");
  // 旧硬编码（GitHub Dark 红绿）必须消失
  assert.ok(!html.includes("rgba(248,81,73"), "热力图仍有硬编码红 rgba(248,81,73,α)");
  assert.ok(!html.includes("rgba(63,185,80"), "热力图仍有硬编码绿 rgba(63,185,80,α)");
  // 统一降级横幅（state-banner 替代旧 degraded-box 色值）
  assert.ok(html.includes("state-banner"), "market.html 缺统一横幅 class");
  assert.ok(!html.includes("degraded-box\"") || html.includes('class="state-banner" id="degraded-box"'), "降级横幅应走统一 state-banner 样式");
});

test("recommend/signals/strategy：页内 --up-dim/--down-dim/--down-strong 重复定义清零", () => {
  for (const page of ["recommend.html", "signals.html", "strategy.html"]) {
    const html = read(page);
    assert.ok(!/:\s*rgba\(224,\s*32,\s*44/.test(html), `${page} 仍有页内 --up-dim 定义`);
    assert.ok(!/:\s*rgba\(10,\s*158,\s*75/.test(html), `${page} 仍有页内 --down-dim 定义`);
    assert.ok(!/--down-strong\s*:\s*#/.test(html), `${page} 仍有页内 --down-strong 定义`);
  }
});

test("index.html color:#fff 清零（按钮/导航字色改 var(--on-accent)）", () => {
  for (const page of ["index.html", "recommend.html", "signals.html", "strategy.html", "market.html", "positions.html"]) {
    const html = read(page);
    assert.ok(!/color\s*:\s*#fff\b/i.test(html), `${page} 仍有 color:#fff（应改 var(--on-accent)）`);
  }
});

test("tokens.css：--on-accent 与 --warn-dim 三主题各定义一次", () => {
  const css = fs.readFileSync(path.join(PUB, "tokens.css"), "utf8").replace(/\r\n/g, "\n");
  // 头部块注释里也提及选择器文本，从「变量定义段」开始切：最后一个选择器出现位置为界
  const defRoot = css.lastIndexOf(":root {");
  const defDark = css.lastIndexOf('[data-theme="dark"] {');
  const defContrast = css.lastIndexOf('[data-theme="contrast"] {');
  const defBase = css.indexOf("全站基础");
  assert.ok(defRoot < defDark && defDark < defContrast && defContrast < defBase, "tokens.css 三组选择器顺序异常");
  const light = css.slice(defRoot, defDark);
  const dark = css.slice(defDark, defContrast);
  const contrast = css.slice(defContrast, defBase);
  for (const [name, seg] of [["light", light], ["dark", dark], ["contrast", contrast]] as const) {
    assert.ok(/--on-accent\s*:/.test(seg), `tokens.css ${name} 缺 --on-accent`);
    assert.ok(/--warn-dim\s*:/.test(seg), `tokens.css ${name} 缺 --warn-dim`);
  }
});

test("涨跌语义三主题锁死：--up 恒红系 / --down 恒绿系（不反转）", () => {
  const css = fs.readFileSync(path.join(PUB, "tokens.css"), "utf8");
  const upVals = [...css.matchAll(/--up\s*:\s*(#[0-9a-fA-F]{6})/g)].map((m) => m[1]);
  const downVals = [...css.matchAll(/--down\s*:\s*(#[0-9a-fA-F]{6})/g)].map((m) => m[1]);
  assert.ok(upVals.length >= 3, "tokens.css 应有三组 --up（浅/深/高对比）");
  assert.ok(downVals.length >= 3, "tokens.css 应有三组 --down");
  const isRed = (h: string) => {
    const r = parseInt(h.slice(1, 3), 16), g = parseInt(h.slice(3, 5), 16), b = parseInt(h.slice(5, 7), 16);
    return r > g + 40 && r > b + 40;
  };
  const isGreen = (h: string) => {
    const r = parseInt(h.slice(1, 3), 16), g = parseInt(h.slice(3, 5), 16), b = parseInt(h.slice(5, 7), 16);
    return g > r + 20 && g >= b;
  };
  for (const h of upVals) assert.ok(isRed(h), `--up=${h} 非红系（红涨语义锁死）`);
  for (const h of downVals) assert.ok(isGreen(h), `--down=${h} 非绿系（绿跌语义锁死）`);
});

test("六页统一横幅样式：同一组变量/圆角/内边距（--warn/--warn-dim/--radius-m/--space-4）", () => {
  // positions（新页）与 market（热力）都有 state-banner；strategy card-error 与 workspace ws-error 走同组变量
  const pos = read("positions.html");
  assert.match(pos, /\.state-banner \{[^}]*var\(--warn\)[^}]*var\(--warn-dim\)[^}]*var\(--radius-m\)[^}]*var\(--space-4\)/s);
  const mkt = read("market.html");
  assert.match(mkt, /\.state-banner \{[^}]*var\(--warn\)[^}]*var\(--warn-dim\)[^}]*var\(--radius-m\)[^}]*var\(--space-4\)/s);
  const strategy = read("strategy.html");
  assert.match(strategy, /\.card-error \{[^}]*var\(--warn\)[^}]*var\(--warn-dim\)[^}]*var\(--radius-m\)[^}]*var\(--space-4\)/s);
  const workspace = read("workspace.html");
  assert.match(workspace, /\.ws-error \{[^}]*var\(--warn\)[^}]*var\(--warn-dim\)[^}]*var\(--radius-m\)[^}]*var\(--space-4\)/s);
});

test("audit-colors.ts 交付约定：扫描 src/public/*.html、tokens 豁免、违规 0 退出 0", async () => {
  const script = path.join(ROOT, "scripts", "audit-colors.ts");
  assert.ok(fs.existsSync(script), "scripts/audit-colors.ts 不存在（任务B交付物）");
  // 直接跑一遍：0 违规必须退出 0（主管复核会跑）
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(
    process.execPath,
    ["--experimental-strip-types", script],
    { cwd: ROOT, encoding: "utf8", timeout: 30000 },
  );
  assert.match(out, /PASSED/, `审计应 PASSED：\n${out}`);
  assert.match(out, /0 处/, "审计应报告 0 处硬编码");
});
