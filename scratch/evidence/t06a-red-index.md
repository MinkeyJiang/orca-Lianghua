# T06-A 失败测试先行（先红）证据索引 · 基线 main@4ab71af（分支 MinkeyJiang/s1-t06a）

测试三文件（27 用例；实现前红，实现后全绿）：

| 文件 | 用例数 | 实现前红况 | 红证据 |
|---|---|---|---|
| tests/migration-v13.test.ts | 7 | 6 红 1 绿（绿者=「旧表结构零变化」基线行为） | t06a-red-v13-full.log |
| tests/t06a-snapshot-store.test.ts | 14 | 14 红（ERR_MODULE_NOT_FOUND: store.ts） | t06a-red-store-full.log |
| tests/t06a-snapshot-api.test.ts | 6 | 6 红（ERR_MODULE_NOT_FOUND: routes.ts） | t06a-red-api-full.log |

红状态运行于实现之前；实现后复跑全绿证明先红后绿闭环。

破坏矩阵（用例 → 注入点/失败原因 → 断言内容）：

## v13 迁移（t06a-red-v13-full.log）

| # | 用例 | 注入点（红因） | 断言内容 |
|---|------|----------------|----------|
| 1 | v13 迁移：四张新表结构 | migrations.ts 无 v13 段，`TARGET_SCHEMA_VERSION !== 13`（12 !== 13 AssertionError） | 四表/字段/唯一约束/CHECK/外键 |
| 2 | 既有 20 表结构零变化 | —（基线行为，无 v13 时不写旧表自然绿） | 旧表 SQL 逐字节不变 |
| 3 | 幂等：首跑→复跑零变化 | `no such table: snapshot`（v13 段缺失） | 行数/旧表数据深比较 |
| 4 | 幂等：崩溃重试不重复 | `no such table: snapshot` | 版本回拨后零变化 |
| 5 | v12→v13 升级零丢失 | `no such table: snapshot`（新表可写段） | 既有 20 表逐行一致 |
| 6 | 原子回滚 | 无 v13 步骤时不抛错（前置 throws 未触发） | 事务原子性/版本不推进 |
| 7 | superseded 状态与 UNIQUE | `no such table: snapshot` | 状态机/幂等键 |

## snapshotStore 点时逻辑（t06a-red-store-full.log；模块文件不存在全红）

| # | 用例 | 注入点 | 断言内容 |
|---|------|--------|----------|
| 1 | PIT-1 D 日 15:00 判定 16:05 入库不可见 | store.ts 缺失（模块级红） | 05 样例：UNAVAILABLE_AT_TIME + 零 actual 行 |
| 2 | PIT-2 次日 09:30 查询仍首版 | 同上 | 当时最后一次修订 |
| 3 | PIT-3 多修订取最新可见 | 同上 | ingested_at 最新且 ≤ decisionAt |
| 4 | PIT-4 无合格行 → NO_REVISION | 同上 | 缺口显式登记 |
| 5 | PIT-5 有效区间归属（市场日） | 同上 | decisionAt ∈ [validFrom, validTo] |
| 6 | REB-1 仅回补行 → rebuilt + RECONSTRUCTION_ONLY | 同上 | 历史重建单列，不冒充当时可用 |
| 7 | REB-2 actual 优先于 rebuilt | 同上 | 当时可见行优先 |
| 8 | IDEM-1 同输入幂等 | 同上 | 同 snapshotId 不重复建 |
| 9 | IDEM-2 revisionIds 顺序无关 | 同上 | 集合语义 |
| 10 | IMM-1 supersede 零变化 | 同上 | C06-1 存储侧：只改状态列 |
| 11 | DIG-1 digest SHA-256；变化→新 id | 同上 | 全清单摘要语义 |
| 12 | DIG-2 行级摘要稳定 | 同上 | digest_partial 可复算 |
| 13 | GAP-1 冲突 → CONFLICT gap | 同上 | 冲突不冒充可用 |
| 14 | RET-1 返回契约 + snapshotId 命名 | 同上 | snap-YYYYMMDD-NNN |

## A06 API（t06a-red-api-full.log；路由文件不存在全红）

| # | 用例 | 注入点 | 断言内容 |
|---|------|--------|----------|
| 1 | API-1 POST 201 | routes.ts 缺失（模块级红） | v2 信封 + snapshotId/digest/excluded |
| 2 | API-2 幂等 200 | 同上 | 同输入返回已有，不重复建 |
| 3 | API-3 400 非法输入 | 同上 | 错误附 code + 非法日历日 |
| 4 | API-4 422 UNAVAILABLE_AT_TIME | 同上 | 缺口超阈值拒建 + excluded 显式 |
| 5 | API-5 GET 200/404 | 同上 | 头+清单摘要+gap；SNAPSHOT_NOT_FOUND |
| 6 | API-6 items 点时查询 | 同上 | reconstruction 标记 + payloadStd 透传 |
