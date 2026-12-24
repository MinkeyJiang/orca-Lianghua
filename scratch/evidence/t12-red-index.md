# T12 失败测试先行（先红）证据索引 · 基线 main@f89b46f（分支 MinkeyJiang/s1-t12）

测试三文件（26 用例；实现前红，实现后全绿）：

| 文件 | 用例数 | 实现前红况 | 红证据 |
|---|---|---|---|
| tests/migration-v14.test.ts | 7 | 7 红（TARGET 12!==13 断言红 / ERR_MODULE_NOT_FOUND: condition.ts） | t12-red-v14-mig-full.log |
| tests/t12-observation-store.test.ts | 11 | 11 红（ERR_MODULE_NOT_FOUND: condition.ts → store.ts 链） | t12-red-store-full.log |
| tests/t12-observation-api.test.ts | 8 | 8 红（ERR_MODULE_NOT_FOUND: routes.ts 链） | t12-red-api-full.log |

红状态运行于实现之前（红日志于 commit df82263 入库）；实现后复跑全绿证明先红后绿闭环。

破坏矩阵（用例 → 注入点/红因 → 断言内容）：

## v14 迁移（t12-red-v14-mig-full.log）

| # | 用例 | 注入点（红因） | 断言内容 |
|---|------|----------------|----------|
| 1 | v14 迁移：两张新表结构 | migrations.ts 无 v14 段（TARGET 12!==13） | observation/preferences 字段/索引/UNIQUE/CHECK/部分唯一索引 |
| 2 | 既有 24 表结构零变化 | ERR_MODULE_NOT_FOUND: condition.ts | 旧表 SQL 逐字节不变 |
| 3 | 幂等：首跑→复跑零变化 | 同上（helpers 导入失败） | 行数/旧表数据深比较 |
| 4 | 幂等：崩溃重试不重复 | 同上 | 版本回拨后零变化 |
| 5 | v13→v14 升级零丢失 | 同上 | 既有 24 表逐行一致 |
| 6 | 原子回滚 | 同上（预置缺列冲突表） | 版本不推进/零残留 |
| 7 | condition_digest 键序无关 | 同上 | canonical 键序无关/数组有序 |

## observation store（t12-red-store-full.log）

| # | 用例 | 注入点 | 断言内容 |
|---|------|--------|----------|
| 1 | C12-1 自选+观察共存 | condition.ts/store.ts 缺失（模块级红） | 零 watchlist 写入 |
| 2 | C12-2 创建不自动加自选/归档不删自选 | 同上 | 自选行数不变 |
| 3 | IDEM-1 重复条件返回原记录 | 同上 | 同 id + created=false + count=1 |
| 4 | IDEM-2 归档后同条件重建 | 同上 | 新 id（部分唯一索引只锁 active） |
| 5 | EXP-1 过期 PATCH 拒绝 | 同上 | 409 + 零写入 |
| 6 | EXP-2 状态过滤 | 同上 | active/archived 过滤 |
| 7 | NOSCAN-1 无扫描写入 | 同上 | scan_results 逐字节零变化 |
| 8 | NOSCAN-2 到期仅提示 | 同上 | status/revision 零变化 |
| 9 | 400-1 非法条件 | 同上 | 400 + 零落库 |
| 10 | 400-2 kind 白名单 | 同上 | 合法 kind 全通过 |
| 11 | RET-1 归档留痕 | 同上 | 条件/创建时间不变 |

## A12 API（t12-red-api-full.log）

| # | 用例 | 注入点 | 断言内容 |
|---|------|--------|----------|
| 1 | API-1 POST 201 | routes.ts 缺失（模块级红） | v2 信封 + watchlist 零触碰 |
| 2 | API-2 重复条件返回原记录 | 同上 | 200 同 id 不重复建 |
| 3 | API-3 非法条件 400 | 同上 | INVALID_CONDITION |
| 4 | API-4 列表+过滤 | 同上 | 状态/标的过滤 |
| 5 | API-5 PATCH/404/过期只读 | 同上 | revision+1 / 404 / 409 |
| 6 | API-6 preferences 持久化 | 同上 | upsert 不重复建行 / 400 |
| 7 | API-7 无扫描写入 | 同上 | 扫描面逐字节零变化 + job 0 行 |
| 8 | API-8 C12 共存 API 面 | 同上 | 移出自选观察保留 |
