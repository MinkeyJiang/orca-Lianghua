# S2-T07 Round 4 先红索引（PM 三轮复检 msg_f2d014a80d27 四项阻塞）

先红日志：`t07r4-red-fixes.log`（9 用例：7 红 / 2 绿——2 绿为 store 语义前置（rebuilt+RECONSTRUCTION_ONLY
在案）与校验零误伤对照，必须先绿才能证明红是「实现缺失」而非「夹具坏」）。

| # | 用例 | 先红表现 | 修复点 |
| --- | --- | --- | --- |
| R4-1a | store 前置：跨日回补冻结为 rebuilt+RECONSTRUCTION_ONLY | （前置，到位即绿） | —（store.ts 语义不变） |
| R4-1b | P0：rebuilt 快照不进严格主回测 | dataSource=frozen/degraded=false/成交 1 笔（round-3 实跑缺陷） | engine.ts rebuilt → RECONSTRUCTION_ONLY 422 拒绝 |
| R4-1c | P0：actual/rebuilt 混合清单只消费 actual | 同上（rebuilt 冒充 frozen） | 同上 |
| R4-2a | P0：直接 SQL 改 payload_std → 拒绝 SNAPSHOT_DIGEST_MISMATCH | executeRun 正常返回且结果变化（finalEquity 9692→9696 同型） | engine.ts 两级 digest 校验（行级+头级） |
| R4-2b | 未篡改快照零误伤 | （对照，到位即绿） | — |
| R4-3a | API 锁定：POST degraded=true → GET 同样 true + provenance 落库 | GET 200 degraded=false/reason=null（硬编码）；run 行无 data_source 列 | run 表 v16 增 data_source/degraded_reason；GET/replay 读持久化值 |
| R4-3b | API 锁定：冻结 run GET/replay provenance 同源 | data_source 列缺失红 | 同上 |
| R4-4a | schema：TARGET=16 + run 三列一次到位 | TARGET=17 红（v17 越界）；provenance 列缺失 | migrations.ts v17 撤销 + v16 DDL 三列 |
| R4-4b | 直改破坏：v16 库三列可写 | 缺列 | 同上 |

## Round 4 破坏变异（均先红 → 还原 → 绿）

| # | 变异 | 红日志 | 红 | 还原 |
| --- | --- | --- | --- | --- |
| ① | rebuilt 拒绝切除（回补冒充冻结） | t07r4-break-p0-rebuilt.log | 2 | 9/9 |
| ② | 载荷级 digest 校验切除 | t07r4-break-p0-digest.log | 1 | 9/9 |
| ③ | GET degraded 硬编码回退 | t07r4-break-get-degraded.log | 1 | 9/9 |
| ④ | v16 provenance 列切除（契约回退） | t07r4-break-v16-columns.log | 7（含 r3 连锁） | 19/19（r3+r4） |

## Round 4 全量绿
- Node：625 tests / 620 pass / 0 fail / 5 skip（t07r4-green-full.log；round3 616/611 → 只增不减）
- tsc 0 错；pytest 56 passed；Playwright ALL CHECKS PASSED（t07r4-playwright.log）；
  v16 drill RESULT=PASS 24 checks（含 runV16Columns replay/incremental，t07r4-rollback-drill.log）；
  生产库 sha256 6cdb9bf5…980ffc 前后一致（t07r4-prod-before/after.txt）
- 已过项未回退：legacy 真实 runBacktest 三路锁 + actual 冻结载荷（同日到数/活表覆盖）+ 参数快照 DB 重放
