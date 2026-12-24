# S2-T07 破坏矩阵（breakage matrix）

> 口径：每个靶点 = 「引擎/迁移实现面被破坏 → 必须变红的锁定用例」。M1–M3 为真实变异执行
> （sed 改源 → 跑测试 → 恢复 → 复跑），日志入 `scratch/evidence/t07-break-m*.log`；
> 其余靶点为迁移/DDL/语义锁面，破坏方式为直接 SQL 或删表删触发器，锁定用例断言即红
> （migration-v16.test.ts 破坏①②为直接 SQL 实测）。

| # | 破坏靶点 | 破坏方式（变异） | 锁定用例（必须红） | 证据 |
|---|---------|----------------|-------------------|------|
| M1 | §5-1 滑点默认 import：`DEFAULT_SLIPPAGE_RATE` 被换成字面量（脱离 backtestDefaults 单源） | sed：`export const DEFAULT_SLIPPAGE_RATE = SLIPPAGE_RATE;` → `= 0 as typeof SLIPPAGE_RATE` | golden「守护 5-1：默认 import 接线锁」（断言 `DEFAULT_SLIPPAGE_RATE === SLIPPAGE_RATE === 0.002` + 种子行一致） | t07-break-m1-slippage-default.log（9/10 fail→恢复 10/10） |
| M2 | §5-2 etfFirstLot 显式路由：`etf ? etf_first_lot : stock_first_lot` 被删（统一取 stock_first_lot） | sed：firstLot 行改为恒 `cost.stock_first_lot` | golden「守护 5-2：stockFirstLot 异值（300）后 ETF 首笔仍=200」（stockFirstLot=300 时 ETF 首笔必须仍 200） | t07-break-m2-etf-routing.log（9/10 fail→恢复 10/10） |
| M3 | §5-3 回读守护（快照禁用分支）：rules_version 快照 `max_monthly_trades.enabled=false` 被忽略（回读当前语义） | sed：两处 `enabled === false` 分支短路（round cap + total cap） | versioning「快照禁用规则：enabled=false → 月频上限放开」（25 日隔日买卖必须突破 8 回合且 0 拒 MONTHLY_CAP） | t07-break-m3-snapshot-disable.log（5/6 fail→恢复 6/6） |
| D1 | append-only（cost_rule）：直接 SQL UPDATE 种子行绕过应用层 | `UPDATE cost_rule SET slippage_rate=0.004 WHERE id=?` | migration-v16「破坏①」：BEFORE UPDATE 触发器 `RAISE(ABORT,'append-only: …')` 异常断言 | migration-v16.test.ts:226（常驻绿=破坏被拦） |
| D2 | append-only（rules_version）：直接 SQL DELETE 快照行 | `DELETE FROM rules_version WHERE id=?` | migration-v16「破坏②」：BEFORE DELETE 触发器 ABORT 断言 | migration-v16.test.ts:240 |
| D3 | 触发器整体被删（DDL 面）：DROP TRIGGER 后再 UPDATE/DELETE | 删 `cost_rule_no_update` 等四触发器 | migration-v16「破坏①②」同用例（触发器缺失 → ABORT 不再抛 → 红）；「触发器四枚齐全」结构断言 | migration-v16.test.ts:117/226/240 |
| S1 | 同版本判定器（§2.2-1）：params 改读 registry 当前 params_json | 引擎改读 `strategies.params_json` | versioning「同版本判定器：params 只读 revisionId 锁定的 params_json 快照」（registry 新版本行后旧 revision 重放必须逐位一致） | execution-versioning.test.ts:150 |
| S2 | T+1（§2.2-2）：当日买入当日可卖 | 引擎删 `lastBuyDate === date` 拒卖分支 | golden「场景二：同日买卖 T+1」断言 T_PLUS_1 拒单存在 → 红 | execution-golden.test.ts:116 |
| S3 | 涨跌停（§2.2-3）：一字板判定删去 | `limitUpDownOf` 返回恒 false | golden「场景三涨停买拒 LIMIT_UP_BUY_REJECTED」「场景四跌停卖拒 LIMIT_DOWN_SELL_REJECTED」→ 红 | execution-golden.test.ts:154/181 |
| S4 | 停牌（§2.2-4）：缺行日不留痕（静默吞） | `missingTradingDaysBetween` 恒 0 / 拒单分支删 | golden「场景五停牌」断言 SUSPENDED 拒单存在 → 红；API 用例同锁 | execution-golden.test.ts:211 |
| S5 | 离场保留（§2.2-5）：离场义务被拒后丢失（不重试） | 删 `pendingExit` 保留/重试 | golden「场景四跌停卖」断言拒单次日成交 → 红（拒后 03-04 无成交即红） | execution-golden.test.ts:181 |
| S6 | 月频双检（§2.2-6）：回合口径/总笔数口径任一被删 | 删 `monthlyRounds`/`monthlyFills` 计数或 cap 判定 | golden「场景六月频双检」（第 17 笔成交后第 9 回合必拒 MONTHLY_CAP）+ versioning「回读守护」反向证明（快照 limit=3 生效） | execution-golden.test.ts:244 / execution-versioning.test.ts:74 |
| S7 | 费用（§2.2-7）：佣金/最低佣金/印花税公式被改 | `buyFee`/`sellFee` 公式改动 | golden「场景一 10 元算例逐分」（fee=0/etf-w3）+「股票首笔」（max(amt×0.00025,5)+卖出印花税）→ 红 | execution-golden.test.ts:53/83 |
| S8 | 首笔股数（§2.2-8）：firstLot 下限步进被删 | 删 `Math.max(firstLot, …)` 或步进 | golden「场景一」断言 shares=200/300 路由 → 红；守护 5-2 双向锁 | execution-golden.test.ts:53/295/313 |
| A1 | A07 契约（400/409/422/201/404）：受理层校验被删 | routes.ts 校验分支删 | backtest-v2-api 400 缺字段/409 VERSION_CHANGED(code 字段)/422 RULE_GAP+UNAVAILABLE_AT_TIME/404 未登记/201 jobId → 红 | backtest-v2-api.test.ts:94/127/148/163/188 |
| A2 | legacy 标签（§2.4）：`legacy:true`/`engine` 字段从旧入口响应移除 | index.ts legacy 挂载点改回 | backtest-v2-api「legacy 标签」+「legacy 锁」（tests/backtest.test.ts 既有零滑点断言保留）+「反向锁 20bp」→ 红 | backtest-v2-api.test.ts:211/230/236 |
| V1 | 引擎隔离（§2.3 run.engine 硬区分）：A07 GET 读 legacy run | GET 查询去 `engine_id='execution-v1'` 过滤 | backtest-v2-api「run 表双跑隔离」→ 红 | backtest-v2-api.test.ts:244 |

## 真实变异执行记录（M1–M3）

- 变异=对工作区源码 sed 修改 → 运行对应用例 → 断言红 → git 工作区还原 → 复跑全绿。
- M1/M2 证据含「破坏红」与「恢复绿」两段；M3 同（新增锁定用例先行验证了引擎的双口径放开 bug——
  见报告「关键设计决策」：快照禁用必须同时放开回合与总笔数两个口径）。
- 迁移/DDL 面破坏（D1–D3）以 migration-v16.test.ts 破坏①②的直接 SQL 执行为准（append-only 语义
  DB 级强制，应用层不可绕过——§2.3）。
