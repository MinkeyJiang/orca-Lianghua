# board-themes-1 交付报告：看板视觉统一 + 多主题

- 分支：`feat/board-themes-1`（基 main@1fc0255，开工前 git fetch 确认为最新；board-fe-2 已在基线内）
- 日期：2026-12-29 · 执行：前端设计工程师（worker）· 复核：主管
- 红线遵守：纯前端改造，**零后端/API/契约/业务逻辑改动**（diff 仅 src/public/* + tests/ + scripts/）；测试容器（:3991/:3992 + 隔离临时 SQLite）验证，生产容器 rt-dashboard 与生产库未触碰；无构建链引入（原生 CSS 变量 + 原生 ES module）。

---

## 1. 截图审计（任务书 §1 交付物）

- before：`scratch/evidence/theme-audit/before/`（五页全页图 + SKIPPED.txt）
- after：`scratch/evidence/theme-audit/after/{light,dark,contrast}/`（五页 × 三主题全页图）
- 脚本：`scripts/shots-themes.ts`（verify-playwright.ts 同款隔离基建：临时 SQLite + 独立端口 + 系统 Chrome）

**六页口径说明**：任务书列 index/strategy/signals/recommend/workspace/market 六页；`market.html` 在仓库中不存在（导航为「建设中」占位链接，:3456 生产实测 404，见 before/SKIPPED.txt 与 after/*/SKIPPED.txt）。三主题切换已覆盖全部导航链接目标，market 上线后自动继承 tokens（页面引用 tokens.css 即可）。

## 2. 差异清单（before 审计结论）与闭环情况

### 2.1 配色不一致
| # | 差异点 | before 事实 | 闭环措施 | 状态 |
|---|---|---|---|---|
| 1 | 全站两套底色体系并存 | index/workspace 深色（#0d1117 GitHub 风），strategy/signals/recommend 白底 v2.2（#f2f4f8/#fff） | 全站统一 tokens.css：浅色默认=v2.2 白底基准；深色主题继承原 GitHub 基因（#0d1117/#161b22） | ✅ |
| 2 | 涨跌色两套色值 | 深色页 #f85149/#3fb950；白底页 #e0202c/#0a9e4b（语义同为红涨绿跌，未反转） | tokens 三主题统一 up/down（深底调亮、白底校准、高对比加深），语义锁死（单测断言三主题块 up=红系 down=绿系） | ✅ |
| 3 | 表头/边框强度不一 | 白底页 uppercase+11px+border-soft；深色页 12px+border 同色 | 统一 --border/--border-soft/--text-faint 层级（th 用 faint） | ✅ |
| 4 | recommend 资格徽章硬编码白底色 | 内联 `#8a6d3b/#fcf8e3/#3c763d/#dff0d8`（Bootstrap 旧色，深色下不可见） | 上收为 `.rec-badge-ineligible/.rec-badge-eligible` 语义 class（warn/down token） | ✅ |
| 5 | refresh.js 冻结角标硬编码琥珀色 | `rgba(210,153,34,.55)/#b45309`（深色下 4.5:1 边缘） | 改 `var(--warn)/var(--up-dim)`，深色实测对比度 7.50:1 | ✅ |

### 2.2 组件样式不一致
| # | 差异点 | before 事实 | 闭环措施 | 状态 |
|---|---|---|---|---|
| 6 | 按钮 | 深色页 #21262d 底/6px 圆角/13px；白底页 #fff 底/7px 圆角/12px | 统一 --control-bg/--control-border/--radius-s，主色 --accent；页面字号特例保留并注释 | ✅ |
| 7 | 卡片/面板 | .card 10px 圆角无阴影 vs .strategy-card/.panel 12px+rgba 阴影 | 统一 --radius-m/--radius-l + --shadow-1 | ✅ |
| 8 | 徽章族 | signal-badge/adv-badge/badge/ws-state 各页自定 rgba 边框 | 全部收敛为 token 边框+dim 底（透明纹理特例已注释缘由） | ✅ |
| 9 | 弹层 | dialog 12px 圆角 rgba(0,0,0,.6) 遮罩；toast #21262d 硬编码 | --radius-m + --overlay + --control-bg + --shadow-2 | ✅ |
| 10 | 顶栏毛玻璃 | 深色 rgba(13,17,23,.92) vs 白 rgba(255,255,255,.92) | --topbar-bg 按主题定义 | ✅ |
| 11 | 滚动条 | 仅白底页定义 #cdd4e0；深色页默认系统样式 | tokens 全局定义，--scrollbar-thumb 随主题 | ✅ |

### 2.3 布局节奏不一致
| # | 差异点 | before 事实 | 闭环措施 | 状态 |
|---|---|---|---|---|
| 12 | 容器宽度 | 首页/工作台 1280px vs 白底页 1440px | 保留页面特例（首页信息密度高、白底三页为宽表设计）；间距/圆角/阴影全走 token | ✅（披露：宽度未强统一，属布局决策非 token 范畴） |
| 13 | 圆角 | 6/7/8/9/10/12px 混用 | --radius-s/m/l 三档收敛（徽章全圆角保留） | ✅ |
| 14 | 阴影 | 深色页无阴影，白底页 rgba(16,24,40,.04) | --shadow-1/2 按主题定义（深色用黑基阴影） | ✅ |

### 2.4 字体/字号层级不一致
| # | 差异点 | before 事实 | 闭环措施 | 状态 |
|---|---|---|---|---|
| 15 | 正文字号 | 首页/工作台 14px vs 白底页 13px | --fs-1..4 层级 token；首页/工作台保留 14px 特例（原设计，已注释） | ✅（披露） |
| 16 | 字体栈 | 各页重复硬编码同一 font-family | --font-sans 单点定义 | ✅ |
| 17 | hint/辅助文字 | --text-dim/--text-faint 两页名同值异 | --text-muted（dim）/--text-faint 统一；faint 从 #909cb2 提深至 #6e7b91 达 AA 4.6:1 | ✅ |

## 3. 多主题实现（任务书 §3）

- **tokens.css**（`src/public/tokens.css`）：`:root`（浅色默认）+ `[data-theme="dark"]` + `[data-theme="contrast"]` 三组；色彩/间距 --space-1..8/圆角 --radius-s/m/l/阴影 --shadow-1,2/字体 --font-sans、--fs-1..4；旧名 --panel/--text-dim 等以别名映射后已全量迁移，五页无断引用。
- **theme.js**（`src/public/theme.js`）：`setTheme/getTheme/initTheme/cycleTheme`，localStorage key `rt-theme`，`rt-theme-change` 事件供图表重绘订阅；单例幂等。
- **防闪白**：五页 `<head>` 内联小脚本（favicon 后、tokens.css 前），读 localStorage 直接设 `data-theme`，首帧即目标主题。reload 断言通过（verify-themes 步骤 2）。
- **切换器**：五页导航栏统一 `[data-theme-toggle]` 按钮（☀/🌙/◐ 循环），theme.js 事件代理绑定。
- **高对比主题**：正文 #000/21:1、muted #1a1a1a/17.4:1、faint #333/12.6:1、up #c40006/5.9:1、down #00662e/6.5:1——全部 ≥ WCAG AA 4.5:1；深色主题涨跌色重新调校（#ff6b60/#4dc26b）语义不变。
- **图表取色**：K 线蜡烛/网格/坐标、权益曲线颜色从 `getComputedStyle` 读 `--up/--down/--chart-grid/--chart-text/--chart-area`，`rt-theme-change` 时整图重绘（app.js 订阅）。

## 4. 验收证据（任务书 §4）

| 验收项 | 结果 |
|---|---|
| before/after 截图（六页 × ≥浅/深） | ✅ before 5 页；after 5 页 × 3 主题（market 404 如实记录） |
| DOM 断言（dataset.theme/localStorage/背景取样） | ✅ verify-themes：5 页 × 3 主题全过（attr、localStorage、body 背景 rgb 三主题基准比对） |
| 主题切换即时+刷新保持+跨页一致 | ✅ 切换按钮点击链 light→dark→contrast + 两次 reload 保持 |
| 三主题涨跌色语义一致 | ✅ 实测（有行情样本）或规则色断言（休市兜底）：三主题 up=红系 down=绿系（light rgb(224,32,44)/rgb(10,158,75)；dark rgb(255,107,96)/rgb(77,194,107)；contrast rgb(196,0,6)/rgb(0,102,46)） |
| 状态组件深色可见 | ✅ #rt-stale-badge 存在且 warn-on-dark 对比度 7.50:1 ≥ 4.5；手动刷新按钮/#status-text 在位 |
| typecheck | ✅ 0 错 |
| npm test 只增 | ✅ 基线 817 tests/812 pass/5 skip/0 fail → 现含新增 tests/board-themes.test.ts 9 项（见 §5 终值） |
| DOM 冒烟 | ✅ scripts/verify-themes.ts ALL CHECKS PASSED |

## 5. 测试计数（只增承诺）

- 新增 `tests/board-themes.test.ts`：9 项单测（枚举/key 契约、setTheme 三态+非法回退、light 移除 data-theme、cycleTheme 循环、getTheme 兜底、事件派发、tokens.css 三组选择器存在、**涨跌语义锁**）。
- 新增 `scripts/verify-themes.ts`：DOM 冒烟（不并入 verify:playwright，避免双跑超时叠加；CI 可单独挂）。
- 新增 `scripts/shots-themes.ts`：before/after 截图工具。
- 既有 797→817（含此前合并批次）全部保留，无删改。

## 6. 已知妥协与披露

1. **容器宽度/正文字号未强统一**（1280 vs 1440、14 vs 13px）：属信息密度设计决策，token 化并注释特例缘由；如需强统一请 PM 定夺。
2. **market.html 不存在**：六页中第五页（热力盯盘）为占位链接，主题基建已就绪，上线时引用 tokens.css 即自动接入。
3. **无 accent-dim/warn-dim token**：徽章透明底纹理复用 --up-dim（8-12% 透明度视觉等效），已逐处注释；后续可补 token 再收敛。
4. **高对比主题阴影置 none**：依赖边框分层，视觉噪音最小化；如需保留阴影可改 --shadow-1。
5. **verify:playwright 未改动**：其白底背景断言（rgb(2xx)）与浅色默认兼容，无需放宽；本轮新增断言独立成脚本。

## 7. 改动面清单

```
src/public/tokens.css          新增（三主题设计变量）
src/public/theme.js            新增（切换/持久化/防闪白配套 init）
src/public/index.html          token 化 + 内联防闪白 + 切换器
src/public/strategy.html       同上（含 :root 上收）
src/public/signals.html        同上（含徽章语义化）
src/public/recommend.html      同上（含资格徽章去硬编码）
src/public/workspace.html      同上（含 ws-state 三态 token 化）
src/public/app.js              图表取色 + rt-theme-change 重绘 + initTheme 接线
src/public/refresh.js          冻结角标颜色 token 化（语义/结构零改动）
tests/board-themes.test.ts     新增 9 项单测
scripts/shots-themes.ts        新增截图工具
scripts/verify-themes.ts       新增 DOM 冒烟
scratch/evidence/theme-audit/  before 5 页 + after 15 页 + SKIPPED 证据
```

后端（src/server/**、src/shared/**、docker/**）零改动 —— `git diff --stat` 可验证。
