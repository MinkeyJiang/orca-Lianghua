/* ============================================================
 * theme.js — 看板主题切换统一模块（board-themes-1 §3）
 * ============================================================
 * 纯原生 ES 单例模块（refresh.js 同款思路），全页共享：
 *  - localStorage key 'rt-theme'（'light' | 'dark' | 'contrast'）
 *  - setTheme/getTheme/initTheme 三个导出 + 便捷 cycleTheme
 *  - initTheme 幂等（单例守卫，重复调用无害）
 *  - setTheme 派发 CustomEvent('rt-theme-change')，图表重绘等订阅用
 *
 * 防闪白：theme.js 之外，各页 <head> 内联一小段脚本（早于 <link tokens.css>
 * 的样式生效即可，实际在 DOM 解析时同步执行），读 localStorage 直接设置
 * documentElement.dataset.theme，首帧即目标主题，无浅→深闪白。
 * 页面仅需：data-theme-toggle 按钮放置（导航栏），theme.js 自动绑定。
 * ============================================================ */

/** 合法主题枚举（与 tokens.css 三组选择器一一对应） */
export const THEMES = ["light", "dark", "contrast"];

/** localStorage key（任务书 §3.3 固定 'rt-theme'） */
export const THEME_KEY = "rt-theme";

/** 读当前主题（非法/缺省 → 'light'） */
export function getTheme() {
  if (typeof localStorage === "undefined") return "light";
  try {
    const v = localStorage.getItem(THEME_KEY);
    return THEMES.includes(v) ? v : "light";
  } catch {
    return "light";
  }
}

/**
 * 应用主题到 <html data-theme>，持久化 localStorage，并派发变更事件。
 * 无 DOM 环境（node 单测）只做纯逻辑，不碰 document。
 */
export function setTheme(theme) {
  const t = THEMES.includes(theme) ? theme : "light";
  if (typeof document !== "undefined" && document.documentElement) {
    const el = document.documentElement;
    if (t === "light") {
      // light = :root 默认浅色：显式移除 data-theme（dataset 删除 + removeAttribute 双保险）
      if (el.dataset) {
        try {
          delete el.dataset.theme;
        } catch {
          /* 替身 dataset 无 delete 语义时走 removeAttribute */
        }
      }
      if (el.removeAttribute) el.removeAttribute("data-theme");
    } else {
      el.dataset.theme = t;
    }
  }
  if (typeof localStorage !== "undefined") {
    try {
      if (t === "light") localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, t);
    } catch {
      /* 隐私模式写入失败：会话内生效即可 */
    }
  }
  if (typeof window !== "undefined") {
    try {
      window.dispatchEvent(new CustomEvent("rt-theme-change", { detail: { theme: t } }));
    } catch {
      /* 无事件环境忽略 */
    }
  }
  return t;
}

/** 循环切换 light → dark → contrast → light */
export function cycleTheme() {
  const cur = getTheme();
  const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
  return setTheme(next);
}

/**
 * 初始化：读持久化主题并应用（幂等；重复 register 忽略）。
 * 自动绑定页面上所有 [data-theme-toggle] 按钮为循环切换，
 * 并把按钮文案同步为「下一主题」提示（☀/🌙/◐）。
 * 返回当前主题（node 导入安全：无 DOM 时返回 'light'）。
 */
export function initTheme() {
  if (typeof window === "undefined" || typeof document === "undefined") return "light";
  if (window.__RT_THEME_SINGLETON__) return getTheme();
  setTheme(getTheme()); // 内联脚本已设 data-theme，此处再走一遍保证状态一致
  const applyToggleLabels = () => {
    const labels = { light: "☀ 浅色", dark: "🌙 深色", contrast: "◐ 高对比" };
    for (const btn of document.querySelectorAll("[data-theme-toggle]")) {
      btn.textContent = labels[getTheme()] || labels.light;
      btn.title = "切换主题（浅色 → 深色 → 高对比循环）";
    }
  };
  applyToggleLabels();
  document.addEventListener("click", (e) => {
    const btn = e.target && e.target.closest && e.target.closest("[data-theme-toggle]");
    if (!btn) return;
    cycleTheme();
    applyToggleLabels();
  });
  window.addEventListener("rt-theme-change", applyToggleLabels);
  window.__RT_THEME_SINGLETON__ = { getTheme, setTheme, cycleTheme };
  return getTheme();
}
