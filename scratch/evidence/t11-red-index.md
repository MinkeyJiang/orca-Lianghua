# S1-T11 先红索引（red-first evidence index）

任务：S1-T11 工作台（A11 聚合层 + T12 挂载 + 前端 + 四页导航 + 窄屏键盘）。
分支 `feat/s1-t11`（自 `integration/s1-batch1@8facff4`，tag batch1-integrated）。

## 1. 用例 → 红原因 → 证据

| # | 用例 | 红阶段 | 红原因（实现缺失点） | 证据文件 |
|---|------|--------|---------------------|----------|
| 1 | API-1 workspace 200 聚合 10 模块 | 红（实现前） | 无 `/api/v2/workspace` 路由 → 404 | t11-red-workspace-full.log |
| 2 | AGG-1 行情源停用 → quotes unavailable 其他正常 | 红（实现前） | 404（无聚合层） | t11-red-workspace-full.log |
| 3 | AGG-2 moduleState 含 timedOut 字段 | 红（实现前） | 404（无聚合层） | t11-red-workspace-full.log |
| 4 | AGG-3 spotRank 注入失败 → 该模块 unavailable | 红（实现前） | 404 / buildWorkspace 不存在 | t11-red-workspace-full.log |
| 5 | AGG-4 慢函数挂起 → 超时模块 timedOut=true | 红（实现前） | 404 / 无 per-module timeout | t11-red-workspace-full.log |
| 6 | AGG-5 批次摘要+观察入口聚合 | 红（实现前） | 404 / 无 batchSummary/observationSummary | t11-red-workspace-full.log |
| 7 | AGG-6 K 线缺数据 → degraded 不画假线 | 红（实现前） | 404 / 无 klinesModuleData | t11-red-workspace-full.log |
| 8 | MOUNT-1 部署态 /api/v2/observations 可达 | 红（实现前） | observation router 未挂载（T05-B 教训：不挂载=404） | t11-red-workspace-full.log |
| 9 | MOUNT-2 部署态 observations POST+PATCH 全链 | 红（实现前） | 同上 | t11-red-workspace-full.log |

红日志：`scratch/evidence/t11-red-workspace-full.log`（9 tests, 0 pass, 9 fail）。
绿日志（复测）：`scratch/evidence/t11-green-t11-only.log`（9 pass / 0 fail）。

## 2. 注入点（破坏矩阵断点）

| 注入点 | 位置 | 用法 |
|--------|------|------|
| 行情源停用（fail-closed，不联网） | `UPDATE source_registry SET status='paused' WHERE provider='eastmoney-push2' AND domain='quote'` | AGG-1：getQuotes 全 failed → quotes 模块 unavailable（T09 用例同款） |
| spotRank 失败注入 | `buildWorkspace({ spotRankFn: async () => ({ ok:false, degraded:true, reason }) })` | AGG-3：一模块失败不影响其他模块 |
| 慢函数挂起注入 | `buildWorkspace({ spotRankFn: () => new Promise(() => undefined), timeoutMs: 80 })` | AGG-4：per-module 预算超时 → timedOut=true（504 语义） |
| K 线空数据注入 | `buildWorkspace({ klinesFn: () => [], watchlistFn: () => [] })` | AGG-6：缺数据 → degraded + degradedReason 显式（不画假线） |
| 挂载点 | `src/server/index.ts`：`app.use(createObservationRouter({ db: getDb() }))` | MOUNT-1/2：部署态 /api/v2/observations 可达（404=未挂载） |

## 3. 逐用例先红日志

首红全量日志（9/9 红）见 `t11-red-workspace-full.log`；每用例首断言红原因见上表
（首红时实现未落地：路由 404、聚合层/超时/降级语义均不存在）。
复红核验（断点注入后仅目标模块变红、其余保持绿）由 AGG-1/3/4/6 用例在绿态下持续覆盖
（源停用→quotes unavailable；spotRank 注入失败→仅 spotRank unavailable；挂起→仅该模块 timedOut；
K 线空→klines degraded）——破坏矩阵在测试内常态化回放。

## 4. 修复映射（红→绿 diff）

| 红原因 | 修复 |
|--------|------|
| 路由 404 | `src/server/index.ts` 新增 `app.get("/api/v2/workspace", wrap(...))`（置于 `wrap` 定义之后）+ `src/server/workspace.ts` buildWorkspace |
| 模块独立降级 | runModule 每 module 独立 try/Promise.race 预算（WORKSPACE_MODULE_TIMEOUT_MS=4000）；失败/超时 → unavailable + data=null |
| 504 语义 | 超时分支 timedOut=true + reason「模块超时（>Nms，504 语义）」 |
| 缺数据不画假线 | 空自选/无异动/空批次等 → degraded + degradedReason（非 unavailable、非假数据） |
| 挂载 404 | index.ts 两行挂载：import createObservationRouter + app.use(...)（T12 报告 §4 步骤落地） |

## 5. 测试计数

- 基线（batch1-integrated）：Node 545 = 540 pass + 5 skip（t09+t10+t12 已并）。
- 本任务新增 9 用例 → 目标 ≥554（only-increase）。实测见 t11-green-full.log。
