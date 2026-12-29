/**
 * board-themes-1 主题单测（tests/board-themes.test.ts）
 *
 * 覆盖（node:test + 注入 DOM 替身，不触网）：
 *  - THEME_KEY 固定 'rt-theme'；THEMES 枚举 = tokens.css 三组选择器
 *  - setTheme：合法值应用 data-theme + localStorage；'light' 回默认（移除 data-theme）
 *  - 非法值回 'light'（不抛错，不写脏状态）
 *  - cycleTheme 循环口径 light→dark→contrast→light
 *  - getTheme 缺省/非法回 'light'
 *
 * node 无真实 DOM：注入最小 documentElement/localStorage/window 替身
 * （与 theme.js 的 typeof 守卫契约一致——DOM 缺失时函数安全退化为纯逻辑）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { getTheme, setTheme, cycleTheme, THEME_KEY, THEMES } from "../src/public/theme.js";

/** 最小 DOM/localStorage/window 替身（theme.js 契约：typeof 守卫下安全） */
function installFakeDom() {
  const attrs = new Map();
  const store = new Map();
  const winListeners = [];
  const datasetObj = {
    // 真实 DOM dataset 语义：delete dataset.theme 调用 deleteProperty；
    // 替身用 Proxy 模拟任意属性删除（theme.js 的 delete + removeAttribute 双路径）。
    removeProperty(name) {
      attrs.delete(String(name));
    },
    setAttribute(name, v) {
      attrs.set(String(name), String(v));
    },
    removeAttribute(name) {
      attrs.delete(String(name));
    },
  };
  const datasetProxy = new Proxy(datasetObj, {
    set(_t, prop, v) {
      if (v === undefined || v === null) attrs.delete(String(prop));
      else attrs.set(String(prop), String(v));
      return true;
    },
    get(_t, prop) {
      if (prop in datasetObj) return datasetObj[prop];
      return attrs.get(String(prop));
    },
    deleteProperty(_t, prop) {
      attrs.delete(String(prop));
      return true;
    },
    has(_t, prop) {
      return prop in datasetObj || attrs.has(String(prop));
    },
  });
  globalThis.document = {
    documentElement: { dataset: datasetProxy, removeAttribute: (n) => datasetObj.removeAttribute(n) },
    addEventListener: () => {},
  };
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
  globalThis.window = {
    dispatched: [],
    addEventListener: (_t, fn) => winListeners.push(fn),
    dispatchEvent: (ev) => {
      globalThis.window.dispatched.push(ev);
      for (const fn of winListeners) fn(ev);
      return true;
    },
  };
  return {
    getThemeAttr: () => attrs.get("theme"),
    hasThemeAttr: () => attrs.has("theme"),
    store,
    winListeners,
  };
}

test("theme 枚举与 key 契约：THEMES=浅/深/高对比 三组，KEY=rt-theme", () => {
  assert.deepEqual(THEMES, ["light", "dark", "contrast"]);
  assert.equal(THEME_KEY, "rt-theme");
  // tokens.css 必须包含三组选择器（:root / [data-theme="dark"] / [data-theme="contrast"]）
  const css = fs.readFileSync(path.resolve(process.cwd(), "src/public/tokens.css"), "utf8");
  assert.match(css, /:root\s*\{/, "tokens.css 缺 :root（浅色默认）");
  assert.match(css, /\[data-theme="dark"\]/, "tokens.css 缺 [data-theme=\"dark\"]");
  assert.match(css, /\[data-theme="contrast"\]/, "tokens.css 缺 [data-theme=\"contrast\"]");
});

test("setTheme('dark')：data-theme 应用 + localStorage 持久化", () => {
  const dom = installFakeDom();
  const t = setTheme("dark");
  assert.equal(t, "dark");
  assert.equal(dom.hasThemeAttr(), true);
  assert.equal(dom.getThemeAttr(), "dark");
  assert.equal(dom.store.get(THEME_KEY), "dark");
  assert.equal(getTheme(), "dark");
});

test("setTheme('light')：回到默认（移除 data-theme，localStorage 清 key）", () => {
  const dom = installFakeDom();
  setTheme("dark");
  const t = setTheme("light");
  assert.equal(t, "light");
  assert.equal(dom.hasThemeAttr(), false, "light 应移除 data-theme（:root 默认即浅色）");
  assert.equal(dom.store.has(THEME_KEY), false, "light 应清 localStorage key");
  assert.equal(getTheme(), "light");
});

test("setTheme('contrast')：高对比主题应用并持久化", () => {
  const dom = installFakeDom();
  setTheme("contrast");
  assert.equal(dom.getThemeAttr(), "contrast");
  assert.equal(dom.store.get(THEME_KEY), "contrast");
});

test("setTheme 非法值：回 'light'，不写脏状态", () => {
  const dom = installFakeDom();
  setTheme("neon");
  assert.equal(dom.hasThemeAttr(), false);
  assert.equal(dom.store.has(THEME_KEY), false);
  assert.equal(getTheme(), "light");
});

test("cycleTheme 循环口径：light → dark → contrast → light", () => {
  const dom = installFakeDom();
  assert.equal(cycleTheme(), "dark");
  assert.equal(cycleTheme(), "contrast");
  assert.equal(cycleTheme(), "light");
  assert.equal(dom.getThemeAttr(), undefined);
});

test("getTheme 缺省回 'light'；localStorage 非法值回 'light'", () => {
  installFakeDom();
  assert.equal(getTheme(), "light");
  setTheme("dark");
  globalThis.localStorage.setItem(THEME_KEY, "bogus");
  assert.equal(getTheme(), "light", "非法存储值按缺省浅色处理");
});

test("setTheme 派发 rt-theme-change 事件（图表重绘订阅契约）", () => {
  const dom = installFakeDom();
  setTheme("dark");
  assert.equal(dom.winListeners.length > 0, false, "无监听时不抛错");
  globalThis.window.addEventListener("rt-theme-change", (ev) => {
    assert.equal(ev.detail.theme, "dark");
  });
  globalThis.window.dispatched.length = 0;
  setTheme("contrast");
  const ev = globalThis.window.dispatched.find((e) => e.type === "rt-theme-change");
  assert.ok(ev, "应派发 rt-theme-change");
  assert.equal(ev.detail.theme, "contrast");
});

test("涨跌色语义锁（红线）：三主题 tokens.css 均 up=红 down=绿，不得反转", () => {
  const css = fs.readFileSync(path.resolve(process.cwd(), "src/public/tokens.css"), "utf8");
  // 逐主题块抽取 --up/--down 值，断言红系/绿系（允许主题内调校明度，语义不变）
  const blocks = {
    root: css.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] || "",
    dark: css.match(/\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/)?.[1] || "",
    contrast: css.match(/\[data-theme="contrast"\]\s*\{([\s\S]*?)\n\}/)?.[1] || "",
  };
  const isRed = (v) => {
    const m = v.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/) || v.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    if (!m) return false;
    const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16);
    return r > g + 40 && r > b + 40;
  };
  const isGreen = (v) => {
    const m = v.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/) || v.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    if (!m) return false;
    const r = parseInt(m[1], 16), g = parseInt(m[2], 16), b = parseInt(m[3], 16);
    return g > r + 20 && g >= b;
  };
  for (const [name, block] of Object.entries(blocks)) {
    const up = block.match(/--up:\s*([^;]+);/)?.[1];
    const down = block.match(/--down:\s*([^;]+);/)?.[1];
    assert.ok(up && down, `${name} 块缺 --up/--down`);
    assert.ok(isRed(up), `${name} --up=${up} 应为红系（红涨绿跌，不得反转）`);
    assert.ok(isGreen(down), `${name} --down=${down} 应为绿系（红涨绿跌，不得反转）`);
  }
});
