# S2-T07 PM 复检修复 · 先红后绿与破坏证据索引（round 2）

> 复检意见 msg_1e9a63801427 三项必修：P0 快照时点隔离 / P1 交易制度统一 / P1 run 复现性闭环。
> 基线：integration/s2@0796846（tag s2-t07-integrated）保留为待修基线；修复在
> MinkeyJiang/s2-t07 新 commit 上进行（同一工作分支，integration tag 不动）。

## 先红（实现前，t07r2-red-fixes.log：11 用例 10 红）

| # | 用例 | 先红断言（实现前 fail） | 对应修复 |
| --- | --- | --- | --- |
| R1 | P0 快照边界：as_of 之后行不进回测 | equity 泄漏 99 元未来行 | kline 查询加 `date <= as_of` |
| R2 | P0 decision_at 晚于 as_of 仍只认 as_of | 03-03 行泄漏进逐日序列 | 同上 |
| R3 | P0 破坏测试：直接 SQL 注入未来行 | 注入后重跑逐日数变化 | 同上 |
| R4 | P0 A07 面：run 落库逐日止于 as_of | 77 元未来行影响净值 | 同上 |
| R5 | P1 交易制度：SZ159995 判 T+1 | isT0Instrument(SZ159995)=true | 从 T0_WHITELIST 移除 SZ159995 |
| R6 | P1 W3 池 14 只逐一核对 | SZ159995 一只判 T+0 | 同上 |
| R7 | P1 legacy 对白名单外 ETF 强制 T+1 | （空洞绿：实现前 executeRun 不存在时脚本路径未触达） | 实现后语义锁 |
| R8 | P1 run.params_json 落库非 NULL+digest | paramsJson/paramsDigest 字段不存在 | ExecutionResult+persistRun 落库 |
| R9 | P1 改 registry 当前行后重放逐位不变 | 重放回读 strategy_revision 被污染 | paramsJsonLocked 快照重放路径 |
| R10 | P1 run 行 params_json 可回读+digest 复验 | persistRun 写 NULL | 同 R8 |
| R11 | P1 显式传参快照口径 | paramsJson 字段不存在 | paramsJson=实际执行参数 canonical |

## 破坏证据（实现后真实变异：改源→红→还原→绿）

| # | 日志 | 变异 | 红的用例 | 恢复后 |
| --- | --- | --- | --- | --- |
| B1 | t07r2-break-p0-boundary.log | kline 查询删 `date <= as_of` 条件（未来数据重新可见） | P0 全部 4 用例（99/77/50 元泄漏+注入后逐日数变化） | 11/11 绿 |
| B2 | t07r2-break-p1-t0-whitelist.log | SZ159995 重新加入 T0_WHITELIST | R5+R6（交易制度双锁） | 11/11 绿 |
| B3 | t07r2-break-p1-params-lock.log | paramsJsonLocked 分支短路（重放回退读 registry） | R9（重放逐位不变锁） | 11/11 绿 |
| B4 | t07r2-break-p1-persist-null.log | persistRun 回退写 NULL | A07 201 用例（params_json 非空可见面） | 20/20 绿（含 v2-api 9） |

## 修复内容（实现面）

1. **P0 快照时点隔离**：`assertReferences` 读 `snapshot.as_of`（头行存在性→边界提取）；
   `executeRun` 的 kline_day 查询加 `AND date <= ?`（as_of 唯一可见边界）。快照之后新增的
   行（无论应用层还是直接 SQL 写入）一律不可见；R3 破坏测试证明直接 SQL 注入被拒。
2. **P1 交易制度统一**：`src/shared/rules.ts` T0_WHITELIST 移除 SZ159995（宽基 ETF 不属
   T+0 回转品种；159 系其余 QDII 保留真实 T+0 语义）；新增 `W3_POOL_T_PLUS_1` 常量固化
   W3 池 14 只全 T+1 口径。legacy（runBacktest.t0）与 execution-v1（T+1 全池）双路径同判。
3. **P1 run 复现性闭环**：ExecutionResult 新增 paramsJson（canonical）+paramsDigest
   （SHA-256）；persistRun 落库 run.params_json（不再 NULL）；ExecutionInput 新增
   paramsJsonLocked（历史 run 行快照为重放唯一参数源，优先级：显式传参>锁定快照>registry）。
   R9 直接破坏测试：UPDATE strategy_revision 当前行后，带快照重放逐位一致、不带快照
   反证分叉（两条路径行为差异可见，证明快照路径必要性）。

## 绿账（round 2 全量）

- t07r2-green-full.log：Node 606 tests / 601 pass / 0 fail / 5 skip（round1 595/590 → 只增不减）
- t07r2-pytest.txt：pytest 56 passed
- t07r2-playwright.log：ALL CHECKS PASSED（隔离库+3990 端口）
- t07r2-rollback-drill.log：v16 drill RESULT=PASS（20/20 checks）
- t07r2-prod-before.txt / t07r2-prod-after.txt：sha256 前后一致（零写入）
- tsc --noEmit：0 错
