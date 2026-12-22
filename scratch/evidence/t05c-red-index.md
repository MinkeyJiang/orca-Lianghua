# S1-T05-C 先红证据索引（Red-First Evidence Index）

> 规则：全部新增/演进用例先红后绿；破坏矩阵注入点逐条留痕；日志入 git（scratch/ 为 gitignore，证据文件 `git add -f` 强制入库）。

## 1. 红色阶段日志对照

| 阶段 | 证据文件 | 红的内容 | 转绿方式 |
| --- | --- | --- | --- |
| G 系列（网关单测） | `t05c-red-gateway.log` | `ERR_MODULE_NOT_FOUND`（`src/server/gateway/sourceGateway.ts` 不存在，13 用例全红） | 实现网关模块后 13/13 绿（`t05c-green-gateway` 见全量日志） |
| W 系列（接线/对齐） | `t05c-red-wiring.log` | W1/W1b 对齐断言红（sidecarTimeouts 4/20s < 25000）；W2/W3 接线点缺失红（6 文件未引网关） | sidecarTimeouts 对齐 25000 + 6 文件接线后 7/7 绿（`t05c-green-wiring.log`） |
| C05 系列（注入回归） | 本文件 §2 | C05-3 红一次（缓存降级路径丢失 accessFailureKind，网关缺陷即时修复） | `finishWithCacheOrDegraded` 透传失败分类后 5/5 绿 |
| 版本演进锁 | （全量日志 `t05c-green-full.log` 红转绿过程） | TARGET_SCHEMA_VERSION 11≠12（q2-registry/migration-v9/migration-v11/postclose 四处版本锁）；N3 20s/4s 超时常量锁 | 版本演进就地更新断言值（只改期望值，用例数与断言数不减），演进理由见报告 §4 |

## 2. 破坏矩阵（注入点 → 期望行为 → 用例）

| 注入点 | 注入内容 | 期望行为 | 用例 |
| --- | --- | --- | --- |
| G1 exec（无登记行） | provider=`no-such-provider` | fail-closed 拒绝，打源计数=0 | `t05c-gateway.test.ts` G1 |
| G1b registry 行 | entitlement=denied / status=paused | fail-closed，不打源，accessFailureKind=entitlement | G1b |
| G2 执行器 | 登记预算 20000 注入 | execWithTimeout 收到 budget_ms=20000 | G2 |
| G3 exec | 连续 throw 网络错误 | 恰 3 次调用（首试+2 重试），退避 1s/3s | G3 |
| G3b exec | HTTP 403 / 429 | 不重试（各 1 次调用） | G3b |
| G4 时钟+exec | 3 连败 → cooldown → tryProbe → 2 轮质量通过 | 熔断期不打源；恢复后打源 | G4 |
| G5b 并发 fetchCached | 5 并发同键 | single-flight 只 1 次打源 | G5b |
| G5c 内容变化 | 同键不同 payload | unchanged（只更 last_checked_at）/ superseded（前版保留） | G5c |
| G6 执行器超预算 | budget=10ms，exec 拖 200ms | 立即 hit-degraded 返回缓存，不挂起 | G6 |
| G6b 无缓存失败 | 无修订行 + exec 失败 | ok:false，不虚标缓存 | G6b |
| C05-1 exec | 200 后 503 | hit-degraded 返回上次内容，旧修订行不覆盖 | `t05c-regression.test.ts` C05-1 |
| C05-2 execWithTimeout | budget=10ms + 慢执行/抛 BudgetExceeded | 不挂起；无缓存键 ok:false 不虚造 | C05-2 |
| C05-3 exec | 403 → 3×网络失败 | 403 只 1 次调用；3 连败熔断，熔断期不打源 | C05-3 |
| C05-4 时钟+exec | cooldown 期满 → 试探 → 2 轮质量 | active 恢复，新批次落修订 | C05-4 |
| W1 常量 | sidecarTimeouts 值 | 每接口 ≥25000（E09 对齐） | `t05c-wiring.test.ts` W1 |
| W1b 侧车只读 | app.py AK_TIMEOUT | =25.0（侧车零改动） | W1b |
| W2/W3 源码 | 6 个取数文件 | 引用 sourceGateway（接线点存在） | W2/W3 |
| W4 源码 | akshare.ts | 无客户端级重试循环（网关唯一负责人） | W4 |
| W5 日历 | 2026-12-25（周五，节假日） | shouldTriggerScheduledScan=false（非交易日不产虚假今日记录） | W5 |
| W6 运行时 | SIDECAR_TIMEOUT_BY_API 运行时值 | 全部 ≥25000 | W6 |

## 3. 全量绿证据

- Node：`t05c-green-full.log`（405 = 400 pass + 0 fail + 5 skip；基线 380 只增不减）。
- pytest：`t05c-pytest.log`（56 passed，与基线一致；侧车零改动）。
- Playwright 隔离库：`t05c-playwright.log`（ALL CHECKS PASSED）。
- 生产库零写入：`t05c-prod-before.txt` / `t05c-prod-after.txt`（SHA-256 与 user_version=10、表行数完全一致；v12 列未落生产库）。
