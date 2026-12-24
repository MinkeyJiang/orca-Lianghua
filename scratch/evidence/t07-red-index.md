# S2-T07 先红证据索引（red-first index）

> 开工顺序：红（预期失败）→ 实现 → 绿。四组先红日志均为实现前捕获；
> 破坏矩阵变异日志（t07-break-m*.log）为「实现后故意破坏→红→还原→绿」的反向证明。

| # | 日志 | 内容 | 先红断言（实现前 fail） |
| --- | --- | --- | --- |
| 1 | t07-red-migration-v16.log | v16 迁移五表+触发器+种子（tests/migration-v16.test.ts，10 用例） | TARGET=16/五表/触发器/种子 全部缺 → 红 |
| 2 | t07-red-golden.log | 黄金账本六场景+守护 5-1/5-2（tests/execution-golden.test.ts） | executeRun 不存在 → 全红 |
| 3 | t07-red-versioning.log | 版本化引用+回读守护（tests/execution-versioning.test.ts，5 用例） | 同上 → 红 |
| 4 | t07-red-a07-api.log | A07 契约+legacy 标签（tests/backtest-v2-api.test.ts，9 用例） | 路由 404 → 红 |

## 绿账（实现后）

- t07-green-full.log：Node 全量 595/590 pass/0 fail/5 skip（基线 560 → 只增不减）
- t07-pytest.txt：56 passed
- t07-playwright.log：ALL CHECKS PASSED（隔离库，端口 3990）
- t07-rollback-drill.log：v16 回退演练 RESULT=PASS（20/20 checks）
- t07-break-m1/m2/m3-*.log：变异红→还原绿（破坏矩阵真实执行证据）
- t07-prod-before.txt / t07-prod-after.txt：sha256 一致（6cdb9bf5…980ffc）→ 生产库零写入

## 破坏矩阵

- t07-breakmatrix.md：18 靶点全表（3 组真实变异 + DDL/语义锁面）
