# T05-A v11 失败测试先行（先红）证据索引 · 基线 main@93ca3e7（分支 MinkeyJiang/s1-t05a）

测试文件：tests/migration-v11.test.ts（8 用例，v11 实现前 7 红 1 绿——绿者=「旧表结构零变化」
基线行为，非新断言；实现后应 8/8 绿）。

逐用例红输出：npx tsx --test tests/migration-v11.test.ts
- t05a-red-v11-full.log：整文件先红汇总（8 用例 7 红 1 绿）

破坏矩阵（用例 → 注入点/失败原因）：

| # | 用例 | 注入点（红因） | 断言内容 |
|---|------|----------------|----------|
| 1 | v11 迁移：五张新表结构 | migrations.ts 无 v11 段，`TARGET_SCHEMA_VERSION !== 11`（10 !== 11 AssertionError） | 五表/字段/唯一约束/CHECK/外键 |
| 2 | 既有 15 表结构零变化 | —（基线行为，无 v11 时不写旧表自然绿） | 旧表 SQL 逐字节不变 |
| 3 | 幂等：首跑→复跑零变化 | `no such table: source_registry`（v11 段缺失） | fullState 深比较 |
| 4 | 幂等：崩溃重试不重复 | `no such table: source_registry` | 版本回拨后零变化 |
| 5 | legacy 种子登记 | `no such table: source_registry`（tests/migration-v11.test.ts:331） | 12 登记行/源族/D04 口径 |
| 6 | legacy 种子幂等 | `no such table: source_registry` | 复跑/回拨不重复插入 |
| 7 | 原子回滚 | `no such table: source_registry`（清障重跑后断言种子行数，先于 throws 前置即红——预置冲突表后 runMigrations 不再抛错因无 v11 步骤） | 事务原子性 |
| 8 | v10→v11 升级零丢失 | `no such table: source_registry`（新表可写段） | 既有数据逐行一致 |

红证据文件：scratch/evidence/t05a-red-v11-full.log（本索引同批入 git）。
红状态运行于 v11 迁移实现之前；实现后复跑全绿证明先红后绿闭环。
