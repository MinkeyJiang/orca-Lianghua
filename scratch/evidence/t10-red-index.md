# S1-T10 先红证据索引（失败测试先行 → 红转绿）

基线 main@f89b46f · 分支 MinkeyJiang/s1-t10 · 先红采集于实现前（trackingBatchQuery / closeOnMarketDay /
marketDayAfter / v14 列 / A10 路由均未实现时）。

## 1. 采集命令与时间线

| 证据文件 | 内容 |
|---|---|
| `t10-red-full.log` | 实现前全量 `pnpm test`：509 tests / 503 pass / 1 fail / 5 skip 中 t10-tracking 文件级红（SyntaxError 模块无导出），其余基线 |
| `t10-red-case1.log` … `t10-red-case7.log` | 逐用例定向运行（`node --experimental-strip-types --test`），7/7 红 |

红形态：7 个用例全部在模块加载期 `SyntaxError: The requested module '../src/server/signal-tracker.ts'
does not provide an export named 'closeOnMarketDay'`（同一根因：实现入口未存在）。这是预期的"先红"——
导出面（closeOnMarketDay / marketDayAfter / trackingBatchQuery）与 v14 存储列是本批新增，任何用例在
实现前都无法通过加载。

## 2. 用例 ↔ 破坏矩阵（注入点 = 红转绿实现入口）

| # | 用例（tests/t10-tracking.test.ts） | 注入点（实现入口） | 破坏方式（注入后会红） |
|---|---|---|---|
| 1 | C10 主场景：3 候选 2 完成 T+1、1 完成 T+5 → 分母 t1=2 / t5=1 | `signal-tracker.ts` `trackingBatchQuery` 分母聚合段（filledN 计算） | 分母混杂：全部登记行进两个分母（filledN.t1=filledN.t5=登记数）或共用单一分母 → C10 要求"各期限独立、仅已回填进入"被破坏 |
| 2 | 停牌不顺延：第 5 个市场日停牌 → T+5 null + missingReason，不取第 6 日 | `signal-tracker.ts` `closeOnMarketDay` / `backfillTrackerReturns` 市场日定位与缺因写入段 | 回退旧口径 `closeAfterTradingDays`（第 N 根 K 行顺延）→ 第 6 日收盘被取为 T+5、missingReason 缺失 → E12 证据被吞 |
| 3 | 旧批次不重计：新批次（新 job）登记后旧批次分母/统计不变 | `signal-tracker.ts` `trackingBatchQuery`（jobId/revisionId 过滤）+ `registerSignalsFromJobEvents` 批次引用写入 | 全表聚合（无 batch_job_id 过滤）→ 新批次行混入旧批次分母，旧批次统计漂移 |
| 4 | 排除离场拦截：exit/blocked 不进跟踪不进分母 | `signal-tracker.ts` 登记侧 `registerSignalsFromJobEvents`（judgement==='buy' 过滤）+ 分母侧 status | exit/blocked 事件行登记进 signal_tracker → 分母膨胀 |
| 5 | 版本引用可追溯：行带 batch_job_id/revision_id/snapshot_id，revisionId 可过滤 | `migrations.ts` v14（加列+索引）+ `registerSignalsFromJobEvents`（引用落值） | 列缺失（加载期红）或引用 NULL（过滤后 0 行，断言红） |
| 6 | A10 API 信封：GET /api/v2/tracking 输出 records/t1Date/t5Date/eligibleN/filledN | `src/server/index.ts` 路由（v2 信封 ok/degraded/reason/traceId/data） | 404（路由未挂）或非信封形态/缺 eligibleN/filledN 字段 |
| 7 | A10 API 参数：jobId/revisionId/cursor/type 生效 + 非法值 400 | `src/server/index.ts` 参数校验段（INVALID_JOB_ID / INVALID_REVISION_ID / INVALID_CURSOR） | 非法值透传查询（200 而非 400）或过滤条件被忽略 |

## 3. 回归面波及（适配型，非先红）

v14 加列对既有迁移测试产生"结构快照被追加列破坏"的预期波及，修复方式 = 局部迁移
`runMigrations(d, { targetVersion: N })`（v9/v11/v13 既有表结构逐字节不变用例改为只迁到本批次目标版本，
锁定"该批次迁移自身零改动旧表"，后续批次演进不再互相污染）：

- tests/migration-v9.test.ts：2 处 TARGET 13→14 断言 + 2 处局部迁移 targetVersion:9
- tests/migration-v11.test.ts：v11 既有 15 表结构/升级用例 → 局部迁移 targetVersion:11（3 处）
- tests/migration-v13.test.ts：v13 既有 20 表结构/升级用例 → 局部迁移 targetVersion:13（3 处）
- tests/migration-v9-fixtures.test.ts：矩阵 5+1 用例 → 局部迁移 targetVersion:9 + user_version=9 断言（4 处）
- tests/postclose.test.ts：1 处 TARGET=14
- tests/signal-tracker.test.ts：backfill 3 用例 K 线种子改市场日（12-16 后：17/18/21/22/23）+ v6 列清单补 v14 追加 5 列
- tests/q2-registry.test.ts：1 处 TARGET=14 演进断言

## 4. 红转绿对照（实现后数字）

| 断言 | 先红 | 后绿 |
|---|---|---|
| t10-tracking.test.ts | 7/7 红（模块无导出） | 7/7 绿 |
| 全量 Node | 文件级红 | **509 tests / 504 pass / 0 fail / 5 skip** |
| tsc | — | 0 错 |

（全量日志：本索引同目录 `t10-green-full-tests.log`）
