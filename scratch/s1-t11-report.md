# S1-T11 交付报告：工作台（A11 聚合层 + T12 挂载 + 前端 + 四页导航）

任务：S1-T11（task_c93c077664d8 / ctx_4e6c001df860）；分支 `feat/s1-t11`（自 `integration/s1-batch1@8facff4`，tag batch1-integrated）。
上一任务 S1-T12（观察模块本体）已双验收闭环（主管+PM 复检 msg_53f2a213927b）；本任务把 T12 挂上部署态并交付工作台聚合层。

## 1. A11 聚合层（GET /api/v2/workspace）

- 新文件 `src/server/workspace.ts`：一次请求聚合十模块——quotes / watchlist / spotRank / anomaly / klines / batch / exposures（A09 摘要投影）/ tracking（A10 分母摘要投影）/ quality（T05 daily-kline 域健康投影）/ observation（T12 入口计数）。
- 每模块独立 `moduleState`：`ok / degraded / unavailable` + `lastSuccessAt`（一次成功后失败保留历史值，不虚造不清空）+ `degradedReason`（显式原因）+ `timedOut`（504 语义）。
- 模块独立执行：`runModule` 每 module 独立 try + Promise.race 预算（缺省 `WORKSPACE_MODULE_TIMEOUT_MS=4000`，交互预算 4s 口径）；一模块失败/超时只影响自身 moduleState，不整页失败（HTTP 仍 200，degraded=true + reason 列出不可用模块）。
- 缺数据不画假线：unavailable/degraded 模块 `data=null`（或空 payload），前端不渲染空图表/假线；「空但正常」（空自选/无异动/无批次/空仓）= degraded + 显式原因，区别于失败。
- 注入面 `WorkspaceDeps`（quotesFn/watchlistFn/spotRankFn/anomalyFn/klinesFn/exposuresFn/trackingFn/qualityFn/observationFn/batchFn/now/timeoutMs/db）供 hermetic 测试逐模块注入替身；生产缺省复用既有模块函数（零新数据源）。
- 挂载：`src/server/index.ts` 新增 `app.get("/api/v2/workspace", wrap(...))`（置于 `wrap` 定义之后，修复过一次路由误置于 wrap 前的 TDZ 错误）。

## 2. T12 挂载（PM 硬条件，验收第一项）

`src/server/index.ts` 两行接线（语义零改动，红线=只接线）：
`import { createObservationRouter } from "./observation/routes.js"` + `app.use(createObservationRouter({ db: getDb() }))`。
测试 MOUNT-1/2 证明部署态 `/api/v2/observations` GET+POST+PATCH 全链可达（不挂载=404，T05-B 教训）。

## 3. 前端工作台（/workspace.html）

- 深色主题（与 index.html 同 CSS 变量）：十模块卡片（顺序=WORKSPACE_MODULES），每卡显示状态徽章（正常/降级/不可用）+ 最近成功时刻 + 降级原因 + 超时标记；degraded/unavailable 卡不渲染空图表（CSS 按 data-state 隐藏明细区）。
- 观察入口卡：active/到期复核/归档 计数 + `/api/v2/observations` 明细链接。
- 密度偏好：compact/cozy/comfortable 下拉 → 应用 body class + `PATCH /api/v2/preferences {density}` 持久化；进页 `GET /api/v2/preferences` 读回。
- 窄屏 360px：响应式单列网格（≤480px），无横向滚动；键盘可达（focus-visible 焦点环显式，不删 outline）；表格区独立滚动（`.ws-scroll` overflow:auto + max-height）。
- 旧四页回归兼容：index/signals/recommend/strategy 导航各加 `<a href="/workspace.html">工作台</a>`；旧链接零改动（书签映射不破，无重定向）。

## 4. QA 证据（scratch/evidence/，已入 git）

| 项 | 结果 | 证据 |
|---|------|------|
| 先红（TDD） | 9 用例实现前全红（0/9） | t11-red-workspace-full.log + t11-red-index.md（红索引+注入点+破坏矩阵） |
| t11 用例 | 9/9 绿 | t11-green-t11-only.log |
| Node 全量 | **554 = 549 pass + 5 skip，0 fail**（基线 545=540+5，only-increase ✓） | t11-green-full.log |
| tsc | 0 errors | 全绿运行内嵌（TSC_OK，见 t11-playwright.log 首行） |
| pytest（侧车） | **56 passed**（与基线完全一致，44.26s） | t11-pytest.log |
| Playwright 隔离库 | **ALL CHECKS PASSED ✓**（含 workspace 渲染/密度持久化/360px 窄屏无横滚/focus-visible 新检查；首轮观察入口空态文案断言过严，修后复绿） | t11-playwright.log + shots/workspace*.png |
| 生产库零写入 | SHA 前后一致（见下） | t11-prod-before.txt / t11-prod-after.txt |

生产库核验：before SHA `3c943d05d83c9bf89a395f4181517b818100f7f7b56228bcff286dacb307ec64`（user_version=13）→ after 同 SHA（PROD_UNCHANGED，零写入；测试全走 `:memory:`/DB_DIR 隔离库；核验仅 `sqlite3 -readonly` 与 shasum）。

### 模块降级注入测试（AGG）

- AGG-1：quote 源停用（fail-closed 不联网）→ 仅 quotes unavailable，watchlist/observation/batch 正常（整页仍 200）。
- AGG-3：spotRank 注入 `ok:false` → 仅 spotRank unavailable 且 data=null，quotes 模块不受影响。
- AGG-4：spotRank 挂起注入（永不 resolve，预算 80ms）→ 该模块 unavailable + timedOut=true（504 语义），其余 ok。
- AGG-6：K 线空库 → klines degraded + degradedReason 显式（不画假线）。

### C11 对照表

| C11 项 | 结论 | 落点 |
|--------|------|------|
| 书签映射/旧链接不破 | 四旧页 URL 零改动、导航仅增链接；/workspace.html 新增 | index/signals/recommend/strategy.html |
| 缺数据不画假线 | degraded/unavailable 卡显示原因、不渲染空图表 | workspace.html + workspace.ts（data=null） |
| 键盘可达/焦点可见 | 卡片 tabindex + :focus-visible 焦点环；Playwright Tab 后 outline 断言 | workspace.html + verify-playwright.ts |
| 表格独立滚动 | .ws-scroll overflow:auto + max-height | workspace.html |
| 回首页可追冲突 | 页脚「回首页」链接 + 各旧页导航可达工作台（双向） | workspace.html |

## 5. 遗留风险

1. `spotRank`/`anomaly` 生产语义依赖侧车可用性：侧车不可用时该模块标 unavailable（预期行为），工作台其余模块不受影响。
2. `lastSuccessAt` 目前为进程内记账（每次请求重建 Map，仅本次聚合内有效）；跨请求保留需持久化（后续任务可接 preferences/source_check_log），当前契约字段已留好。
3. workspace 端点未做缓存：每请求实时聚合十模块（每模块 4s 预算上限，最坏 ~4s 总耗时，因为并行 collect）；高频轮询场景可后续加短 TTL 缓存。
4. 旧页新增导航链接未逐页截图回归（Playwright 断言已覆盖四页链接存在性）；旧页自身交互未动。

—— 交付范围仅 T11（不动 quality/snapshot/observation 引擎语义；未接新数据源；未动生产库；未合并 main）。
