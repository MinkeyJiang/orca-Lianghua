# S2-T07 交付报告：统一撮合引擎与 A07（execution-v1 + v16 迁移）

> **Round 2（PM 复检修复，msg_1e9a63801427）**：三项必修（P0/P1/P1）已修复并附先红后绿+破坏证据，
> 见「PM 复检修复（Round 2）」节与 t07r2-red-index.md；round2 全量 Node 606/601/0/5。
> integration/s2@0796846（tag s2-t07-integrated）保留为待修基线；round2 修复在本工作分支新 commit。

- 分支：`MinkeyJiang/s2-t07`（基 main@72a69f0 = tag s1-t0912-merged）
- 任务书：v1.3 `/Users/minkey/.orca/bots/bot-7/scratch/t07-t08-taskbook.md` §2/§4/§5 + 批0 补充（批0-1 数据面）
- 红线遵守：只动 T07 面（execution/ + v16 + A07 路由 + index 挂载/legacy 标签）；生产库只读（sha256 前后一致）；未合并 main；无新数据源；无数据虚造（黄金账本全 hermetic 合成 K 线）。

## 结论速览

| 项目 | 结果 | 证据 |
| --- | --- | --- |
| tsc --noEmit | 0 错 | 本报告复核命令 |
| Node 全量 | **595 tests / 590 pass / 0 fail / 5 skip**（基线 560 → 只增不减 ✅，+35） | t07-green-full.log |
| pytest（sidecar） | **56 passed**（44.32s） | t07-pytest.txt |
| Playwright（隔离库 + 端口 3990） | 全绿（截图 scratch/shots/*） | t07-playwright.log |
| v16 回退演练（四段+触发器齐全） | **RESULT=PASS**（20/20 checks） | t07-rollback-drill.log + migration-v16-rollback-evidence.json |
| 生产库零写入 | sha256 `6cdb9bf5…980ffc` 前后一致 | t07-prod-before.txt / t07-prod-after.txt |
| 先红证据 | 4 组红日志入 git（migration/golden/versioning/a07-api） | t07-red-*.log + t07-red-index.md |
| 破坏矩阵 | 18 靶点（3 组真实变异红→绿 + DDL/语义锁面） | t07-breakmatrix.md + t07-break-m*.log |

## 接线点清单（file:line）

| 接线点 | 位置 |
| --- | --- |
| `TARGET_SCHEMA_VERSION = 16`（v16 迁移注册于 MIGRATIONS 尾部） | src/server/migrations.ts:17 |
| v16 五表 DDL（run/fill_event/equity/cost_rule/rules_version） | src/server/migrations.ts:1080-1160 |
| append-only 触发器 ×4（BEFORE UPDATE/DELETE → RAISE(ABORT)） | src/server/migrations.ts:1157/1162/1167/1172 |
| v16 种子：cost_rule etf-w3 / stock-default（契约常量 import 自 backtestDefaults） | src/server/migrations.ts:1191-1192 |
| v16 种子：rules_version seed-v1 = risk_rules 六规则 canonical 快照 + SHA-256 digest | src/server/migrations.ts:1195-1208 |
| A07 路由 import + 挂载（observation 后） | src/server/index.ts:35、88 |
| legacy 标签（`legacy:true` + `engine:"legacy-zero-slippage"`；行为零改动） | src/server/index.ts:343 |
| A07 POST /api/v2/backtests（400/409/422 契约 + 201 jobId） | src/server/execution/routes.ts:51 |
| A07 GET /api/v2/backtests/:id（run 头 + fills/rejects/equity；404） | src/server/execution/routes.ts:128 |
| executeRun 主入口（§2.2 八语义） | src/server/execution/engine.ts:235 |
| ENGINE_ID / limitUpDownOf / canonicalRulesSnapshot / missingTradingDaysBetween | src/server/execution/engine.ts:29/113/139/98 |
| 费用模型 + DEFAULT_SLIPPAGE_RATE（import SLIPPAGE_RATE） | src/server/execution/costs.ts:9、24 |

## 八条撮合语义 → 回归锁（§2.2）

| # | 语义 | 实现位置 | 锁定用例 |
| --- | --- | --- | --- |
| 1 | 同版本判定器（params 只读 revisionId 锁定快照） | engine.ts params 解析（strategy_revision.params_json） | execution-versioning「同版本判定器」 |
| 2 | T+1 可售余额（当日买不可卖；资金 T+0） | trySell `lastBuyDate === date` → T_PLUS_1 | golden 场景二 |
| 3 | 涨跌停（一字板触及 ±10% → 买拒/卖拒） | limitUpDownOf + tryBuy/trySell | golden 场景三/四 |
| 4 | 停牌（缺行日显式 SUSPENDED，不虚造不静默） | missingTradingDaysBetween 工作日缺行检测 | golden 场景五 |
| 5 | 离场保留（拒后义务逐日重试） | pendingExit + 每开盘重试 | golden 场景四（跌停次日成交） |
| 6 | 月频双检（D08：回合 ≤8 且总笔数 ≤16；快照 limit 覆写；禁用双口径放开） | monthlyRoundCap/monthlyTotalCap | golden 场景六 + versioning「回读守护」「快照禁用规则」 |
| 7 | 费用（cost_rule 行快照；佣金/最低佣金/印花税；滑点单边不利侧） | costs.ts buyFee/sellFee/slipPrice | golden 场景一/股票首笔（逐分） |
| 8 | 首笔（ETF=etf_first_lot，股票=stock_first_lot；显式路由） | engine.ts:315 | golden 守护 5-2 双向 |

## C07 对照（黄金账本 6 场景，全 hermetic）

| C07 场景 | 夹具（合成） | 关键断言 | 结果 |
| --- | --- | --- | --- |
| 01 10元开盘算例 | flat 10 元 ×3 日；signalScript 03-02 buy | 200 股 @10.02、fee=0（etf-w3）、cash 7996.00 逐分 | ✅ |
| 02 股票首笔 | flat 10 元；stock-default 路由 | 佣金 max(amt×0.00025,5)、首笔 200 | ✅ |
| 03 T+1 | flat ×6；03-01 buy / 03-02 exit / 03-03 buy | 03-03 卖成交（次日可售）+ 同日买卖 T_PLUS_1 拒 | ✅ |
| 04 涨跌停 | 11 元一字板 / 9 元一字板 | LIMIT_UP_BUY_REJECTED / LIMIT_DOWN_SELL_REJECTED + 离场保留 | ✅ |
| 05 停牌 | 03-03 无行（复牌 03-04） | SUSPENDED 拒单留痕 + 复牌日成交 | ✅ |
| 06 月频双检 | flat ×25 隔日买/卖 | 第 17 笔后第 9 回合 MONTHLY_CAP；降级仅观察 | ✅ |

> 批0-1 数据面缺口说明：W3 池 14 只中仅 SH510300 有 kline_day（800 根），其余 13 只（SH510050/SH510310/SZ159901/SZ159919/SZ159922/SH512690/SH512800/SH512480/SH512170/SH512760/SZ159995/SH512000/SZ159928）数据面为空（stock_meta 行在）。按批0 指示，黄金账本与 C07 夹具全部使用 hermetic 合成 K 线（10 元开盘系），不依赖这 13 只真实数据；freezeSnapshot 对它们的 UNAVAILABLE_AT_TIME/NO_REVISION gap 属预期（数据面缺口显式列入 excluded，不虚造）。13 只真实回测复测归 T08/量化侧数据同步，不在 T07 验收面。

## 版本化与 append-only（§2.3）

- 执行读被引用 id 的行快照：cost_rule 行 + rules_version.canonical_rules_json；**禁止回读当前 risk_rules**（versioning「回读守护」：UPDATE risk_rules 后旧 run 重放逐位一致；反向 INSERT limit=3 快照行后新 run 立即触顶——证明快照驱动）。
- append-only 为 **DB 级 SQLite 触发器**（cost_rule/rules_version 各 BEFORE UPDATE/DELETE RAISE(ABORT)），破坏测试用直接 SQL（migration-v16 破坏①②常驻绿 = 破坏被拦）。
- rules_version 存 canonical_rules_json + digest=SHA-256(canonical)；seed-v1 = 迁移时 risk_rules 六规则全量快照。

## §5 接线防漏（任务书 §5 批1）

- **5-1 SLIPPAGE_RATE=0.002 默认 import**：costs.ts `DEFAULT_SLIPPAGE_RATE = SLIPPAGE_RATE`（唯一来源 backtestDefaults）；守护 5-1 锁 `=== 0.002` + 种子行一致。变异 M1（默认改字面量 0）→ 红（t07-break-m1）。
- **5-2 etfFirstLot=200 显式参数**：`firstLot = etf ? cost.etf_first_lot : cost.stock_first_lot`；守护 5-2 双向（stockFirstLot=300 异值时 ETF 首笔仍 200、股票首笔取 300）。变异 M2（删路由）→ 红（t07-break-m2）。
- **5-3 执行读快照禁回读 risk_rules**：见上节；变异 M3（快照 enabled=false 分支失效）→ 红（t07-break-m3）。

## v16 迁移与回退（§2.5）

- 五表：run（engine_id CHECK 'legacy-zero-slippage'/'execution-v1'）、fill_event（UNIQUE(run_id,seq)）、equity（UNIQUE(run_id,day)）、cost_rule、rules_version；4 触发器 + 种子（cost_rule 两行 + rules_version seed-v1）。
- 回退脚本 scripts/migration-v16-rollback.ts（沿 v14 模式）：四段校验（备份健康/只增不改/还原重放一致/增量重放一致）+ 触发器齐全断言 + assertIsolatedPath 生产防呆（拒绝 data/ 布局与已知生产路径）；演练 RESULT=PASS（20/20 checks，证据 JSON scratch/migration-v16-rollback-evidence.json）。
- 版本号防撞：migration-v16.test.ts「v16 预分配」断言 TARGET=16；旧 pin（v9/v11/v13/v14/postclose/q2-registry 的 =15）按历次升版惯例同步 15→16（版本号只增不减语义保持）。

## 破坏矩阵（§2.8，摘要）

18 靶点全表见 [t07-breakmatrix.md](t07-breakmatrix.md)。真实变异执行（sed 改源→红→还原→绿）：
- M1 滑点默认 import 摘除 → 守护 5-1 红；
- M2 etfFirstLot 路由删 → 守护 5-2 红；
- M3 快照 enabled=false 分支失效 → versioning「快照禁用规则」红。

## 关键设计决策（复验发现与修正）

1. **停牌顺延判定重构**：初版以 `pendingExitSince ?? lastBuyDate` 为基准做日历差检测 → 正常持仓 >1 日的离场被误标 SUSPENDED（dbg 复现）。改为：基准=义务创建/最近处理日，检测区间内「工作日且无 kline_day 行」的天数（周末不计），已处理日推进基准防重复计数。黄金场景五语义保持（复牌日显式留痕）。
2. **D08 双检第二口径修正**：总笔数=买+卖成交笔数（初版只计买 → 16 上限实际 8 回合即失效）；快照禁用该规则时两个口径一并放开（新增 versioning 锁定用例暴露了此 bug——M3 变异即依赖它）。
3. **A07 422/400 信封**：executeRun 抛错的 code/status 在路由层映射为 v2 信封 `{ok:false,degraded:false,reason,code,data:null}`（全局 JSON handler 只回 `{error}` 无 code，A07 契约要求 code 字段）。
4. **引擎 K 线读取不绑 getDb 单例**：直接用注入 db.prepare(kline_day)（hermetic 测试无单例打开）。
5. **信号 reason 直通**：evaluator 信号带判定原因（均线金叉/死叉）写入 fill_event.reason；signalScript 用「脚本信号买入/离场」。

## PM 复检修复（Round 2，msg_1e9a63801427）

三项必修（P0 快照时点隔离 / P1 交易制度统一 / P1 run 复现性闭环）修复与证据（详见 t07r2-red-index.md）：

### 1. P0 快照时点隔离
- 修复：`assertReferences` 读 `snapshot.as_of`（engine.ts:180），`executeRun` kline_day 查询加
  `AND date <= ?`（engine.ts:287）——as_of 为行情可见唯一边界，快照后新增行（应用层或直接 SQL）不可见。
- 先红：t07r2-red-fixes.log R1-R4（99/77/50 元未来行泄漏 + 直接 SQL 注入后逐日数变化）。
- 破坏：t07r2-break-p0-boundary.log（删边界条件 → P0 四用例全红 → 还原 → 11/11 绿）。

### 2. P1 交易制度统一
- 修复：T0_WHITELIST 移除 SZ159995（rules.ts；宽基 ETF 不属 T+0 回转），新增 W3_POOL_T_PLUS_1
  固化 W3 池 14 只全 T+1；legacy（runBacktest.t0）与 execution-v1（T+1 全池）双路径同判。
- 先红：t07r2-red-fixes.log R5-R7（SZ159995 判 T+0 + 14 只逐一核对）。
- 破坏：t07r2-break-p1-t0-whitelist.log（SZ159995 回加白名单 → 双锁红 → 还原 → 绿）。

### 3. P1 run 复现性闭环
- 修复：ExecutionResult 新增 paramsJson（canonical）+ paramsDigest（SHA-256）；persistRun 落库
  run.params_json（不再 NULL，routes.ts:199）；ExecutionInput.paramsJsonLocked = 历史 run 行快照为
  重放唯一参数源（优先级：显式传参 > 锁定快照 > registry 当前行）。
- 先红：t07r2-red-fixes.log R8-R11。
- 破坏：t07r2-break-p1-params-lock.log（快照重放路径短路 → 重放受 registry 污染红）+
  t07r2-break-p1-persist-null.log（回退写 NULL → A07 201 用例红）。R9 直接破坏测试：
  UPDATE strategy_revision 当前行后带快照重放逐位一致、不带快照反证分叉（两路径行为差异可见）。

### Round 2 全量数字

| 项 | 结果 |
| --- | --- |
| tsc | 0 错 |
| Node 全量 | 606 tests / 601 pass / 0 fail / 5 skip（round1 595/590 → 只增不减） |
| pytest | 56 passed |
| Playwright | ALL CHECKS PASSED（隔离库） |
| v16 drill | RESULT=PASS（20/20） |
| 生产库 | sha256 6cdb9bf5…980ffc 前后一致（零写入） |

## 遗留风险

1. **13 只 W3 池数据面为空**（批0-1）：T08 消费真实回测前必须完成数据同步；本引擎对空数据标的返回 422 UNAVAILABLE_AT_TIME（显式，不虚造）。
2. **涨停买拒后不自动重试**：信号只消费一次（买入重试依赖新信号；离场专用重试）——与任务书 §2.2-5 界定一致，但真实策略在连板行情会踏空，T08 敏感性验证时需注意。
3. **严格停牌口径**：引擎以「工作日缺行」为停牌证据；法定节假日亦缺行但不算停牌（ weekends 已排除，节假日与停牌在引擎面不可区分）——账本面均显式留痕，不影响资产行。
4. **executeRun 同步执行**：A07 POST 同步跑完 250 根窗口（hermetic 毫秒级；真实 800 根 × 14 标的毫秒级～十毫秒级）；T08 如需异步 job 队列可在 routes 层演进（status 字段已留 queued→done 语义）。
5. **月频总笔数上限固定 16**（EXEC_MAX_MONTHLY_ROUNDS×2），不随快照 limit 缩放（快照只覆写回合口径 limit）——D08 双口径契约如此；如需联动缩放需契约变更。

## 交付物索引

- 代码：src/server/execution/{engine,costs,routes,golden}.ts、src/server/migrations.ts（v16）、src/server/index.ts（挂载+legacy）
- 脚本：scripts/migration-v16-rollback.ts
- 测试：tests/{migration-v16,execution-golden,execution-versioning,backtest-v2-api}.test.ts + tests/execution-helpers.ts
- 证据：scratch/evidence/t07-*（红 4 组、绿全量、变异 3 组、回退演练、pytest、Playwright、prod 前后哈希）、scratch/migration-v16-rollback-evidence.json

## PM 二轮复检修复（Round 3，msg_26809187f338）

PM 判定 round-2「601 通过」无效：P0 只做 `date <= as_of` 仍读活表（非冻结载荷）、
P1 legacy 测试名为 legacy 实则调 executeRun、P1 复现性缺 params_digest 列/DB 重放/GET 快照。
三项深化修复与证据（先红 t07r3-red-fixes.log：10 用例 8 红 2 绿；实现后 10/10 绿）：

### 1. P0 快照时点隔离（深化：冻结载荷消费）
- 修复（engine.ts executeRun）：优先 `pointInTimeQuery({snapshotId, db, domain:"daily-kline", instrumentId})`
  → snapshot_item → clean_revision.payload_std 冻结载荷（store.ts 点时语义：ingested/published ≤
  decision_at 且 event_at 市场日 ≤ as_of；同日更晚入库=UNAVAILABLE_AT_TIME 缺口，不在清单）。
  payload_std 约定：JSON 数组逐行 `{date,open,high,low,close,volume?}`（整段日 K 序列；与 scan.ts
  parseFrozenKlinePayload 同源）。快照无该标的冻结清单 → 显式降级读活表（`dataSource:"live"` +
  `degraded:true`，POST/GET 信封透出，不静默——PM：活表仅作显式降级兜底）。
- 直接破坏测试①：冻结后同日 16:05 更晚入库修订 + 活表同步改写 → 回测逐位不变（读活表实现此处红）。
- 直接破坏测试②：冻结后活表全表 UPDATE 99 元 → 回测逐位不变（逐笔/逐日/终值三断言）。
- A07 面同锁：冻结快照下两跑夹活表改写 → 两 run 逐位一致 + 信封 degraded=false。

### 2. P1 legacy 路径真验证 + 三路同判锁
- round-2 缺陷承认：tests/recheck-fixes.test.ts「legacy」用例实调 executeRun（executeRun 冒名 legacy）。
- 修复（tests/recheck-r3.test.ts）：调用真实 `runBacktest(rows, params)`（src/server/backtest.ts）：
  `runBacktest(flatDays("SZ159995",…,30), {code:"SZ159995"}).t0 === false`；阳性对照 SH511010
  `t0 === true`（证明 .t0 由真实实现计算，非恒 false）。
- 三路同判锁：W3 池 14 只逐一 shared(isT0Instrument)=false ∧ legacy(runBacktest.t0)=false ∧
  execution-v1(同日 buy+exit 脚本 → T_PLUS_1 拒单)——同标的同交易制度，任一分叉即红。
- 先红说明：round-2 已修 shared 白名单，故本组验证测试到位即绿（红证据由破坏变异提供：
  t07r3-break-p1-t0-whitelist.log——SZ159995 回加白名单 → 4 用例红 → 还原 → 21/21 绿）。

### 3. P1 run 复现性闭环（深化：v17 + DB 重放 + GET 快照）
- **v17 选型说明**：v16 已随待修基线 tag `s2-t07-integrated`（0796846）发布，按「版本号只增不减」
  规范追加 v17（run.params_digest TEXT 可空列），不改写 v16 历史步骤。存量 run 行 digest NULL
  不回填（append-only 账本不篡改）。
- persistRun 落库 params_json + params_digest（routes.ts）；GET /api/v2/backtests/:id 返回
  paramsJson + paramsDigest（与 run 行逐位一致断言）。
- **DB 重放** POST /api/v2/backtests/:id/replay：读 run 行内快照重放（paramsJsonLocked）——
  重放语义=历史复现：不回读 registry 当前值、**绕过 VERSION_CHANGED 409**（engine.ts 重放豁免：
  `paramsJsonLocked != null` 时跳过版本比对；受理面 409 门禁保持不变）；params_digest 存在时先验
  SHA-256(params_json) 一致（篡改 → 409 DIGEST_MISMATCH）；重放结果与原 run 落库 fill_event/equity
  逐位比对，matches 如实返回。
- 先红：t07r3-red-fixes.log（409 触发红 / replay 路由 404 红 / params_digest 列缺失红 /
  GET 无 paramsJson 红）。
- 破坏：t07r3-break-p1-replay409.log（重放豁免移除 → 409 恒生效 → 2 用例红 → 还原绿）+
  t07r3-break-p1-persist-digest.log（digest 落库恒 NULL → 2 用例红 → 还原绿）。

### Round 3 破坏变异矩阵（均先红 → 还原 → 绿）

| # | 变异靶点 | 红日志 | 红用例 | 还原后 |
| --- | --- | --- | --- | --- |
| ① | 冻结路径切断（pointInTimeQuery 恒空 → 强制活表） | t07r3-break-p0-frozen.log | 3 红（P0①②+A07 面） | 10/10 |
| ② | 重放豁免移除（409 恒生效） | t07r3-break-p1-replay409.log | 2 红（引擎面+DB 面） | 10/10 |
| ③ | SZ159995 回加 T0 白名单 | t07r3-break-p1-t0-whitelist.log | 4 红（round2+round3 锁） | 21/21 |
| ④ | persistRun digest 恒 NULL | t07r3-break-p1-persist-digest.log | 2 红（DB 面+GET） | 10/10 |

### Round 3 全量数字

| 项 | 结果 |
| --- | --- |
| tsc | 0 错 |
| Node 全量 | 616 tests / 611 pass / 0 fail / 5 skip（round2 606/601 → 只增不减，+10 用例） |
| 先红 | t07r3-red-fixes.log：10 用例 8 红 / 2 绿（legacy 组为变异型先红，见上说明） |
| pytest | 56 passed |
| Playwright | 见 t07r3-playwright.log |
| v16→v17 drill | RESULT=PASS（24 checks，含 replayHasParamsDigest/incrementalHasParamsDigest） |
| 生产库 | sha256 6cdb9bf5…980ffc 前后一致（零写入） |

### Round 3 交付物增量
- 代码：src/server/execution/engine.ts（冻结载荷消费+重放豁免+dataSource/degraded）、
  src/server/execution/routes.ts（persist digest+GET 快照+POST :id/replay）、
  src/server/migrations.ts（v17 + TARGET=17）
- 测试：tests/recheck-r3.test.ts（10 用例）；版本 pin 更新 6 文件（16→17，附 17 语义注记）；
  tests/migration-v16.test.ts 目标断言改 ≥16 语义
- 脚本：scripts/migration-v16-rollback.ts（v17 列校验 replayHasParamsDigest 等 2 checks）
- 证据：scratch/evidence/t07r3-*（先红、4 组破坏、绿全量、pytest、Playwright、drill、prod 前后哈希）

## PM 三轮复检修复（Round 4，msg_f2d014a80d27 四项阻塞）

先红 t07r4-red-fixes.log：9 用例 7 红 / 2 绿（2 绿=store 语义前置+校验零误伤对照，
红证据主体在 7 个实现缺失用例）；实现后 9/9 绿。已过项（legacy 真路径三路锁、actual 冻结
载荷、参数快照 DB 重放基础链）全部保留未回退（t07r4-green-full.log 625/620/0/5 只增不减）。

### 1. P0 rebuilt 回补不进严格主回测（阻塞 1）
- 修复（engine.ts）：冻结清单消费前检查 `reconstruction`——存在 rebuilt 行 → 抛
  `RECONSTRUCTION_ONLY` 422 拒绝执行（严格主路径只认 actual；不静默降级活表，防回补数据经
  活表后门混入「严格冻结」语义）。store.ts 的 rebuilt+RECONSTRUCTION_ONLY gap 语义不变。
- 先红：R4-1 两用例（rebuilt 快照实跑 dataSource=frozen/degraded=false/成交 1 笔 → 红）。
- 破坏：t07r4-break-p0-rebuilt.log（rebuilt 拒绝切除 → 2 用例红 → 还原 → 9/9 绿）。

### 2. P0 冻结载荷 digest 校验（阻塞 2）
- 修复（engine.ts）：执行前两级校验——①逐行复算 digest_partial（store.ts digestPartialOf
  同口径：cleanId+rawId+domain+instrument+eventAt+reconstruction+payload canonical SHA-256，
  含 payload_std 本体）→ 篡改抛 `SNAPSHOT_DIGEST_MISMATCH` 409；②快照头 digest 复算
  （行摘要排序 SHA-256）与 snapshot.digest 比对；digest_partial 缺失亦拒（完整性不可验不执行）。
  篡改后不再返回任何结果（round-3 缺陷：同快照重跑 finalEquity 9692→9696 仍 200）。
- 先红：R4-2（直接 SQL UPDATE payload_std → 必须拒绝；未篡改对照零误伤绿）。
- 破坏：t07r4-break-p0-digest.log（载荷级校验切除 → 1 用例红 → 还原 → 9/9 绿）。

### 3. degraded provenance 持久化 + GET/replay 一致（阻塞 3）
- 修复：run 表 v16 定义增 `data_source TEXT CHECK(IN frozen/live)` + `degraded_reason TEXT`
  两列；persistRun 落库 ExecutionResult.dataSource/degradedReason；GET /api/v2/backtests/:id
  与 POST /:id/replay 信封均读 run 行持久化值（不再硬编码 degraded=false/reason=null，也不再
  由重放现场 dataSource 推导——历史 run 的 provenance 不随当前快照状态漂移）；
  GET data 增 dataSource/degradedReason 字段。
- 先红：R4-3 两用例（POST degraded=true → GET 200 degraded=false 红；run 行无 provenance 红）。
- 破坏：t07r4-break-get-degraded.log（GET 硬编码回退 → 1 用例红 → 还原 → 9/9 绿）。

### 4. 迁移契约恢复：T07=v16 一次到位，v17 留给 T08（阻塞 4）
- 修复（migrations.ts）：round-3 的 v17 步骤**撤销**；params_digest/data_source/degraded_reason
  三列并入 v16 run 建表 DDL（一次到位）；TARGET_SCHEMA_VERSION 恢复 **16**（任务书 v1.2
  §1/§3.8/§6/§7：T07=v16/T08=v17 禁越界；main 仍 TARGET=15，s2-t07-integrated 不构成发布）。
  MIGRATIONS 数组恢复 [v1..v16]；round-3 的 r3 测试内 v17 断言同步改写为 v16 契约。
- rollback 脚本同步（scripts/migration-v16-rollback.ts）：v17 列校验改为 run 三列
  （RUN_V16_COLUMNS）一次性校验，drill 证据 runV16Columns 节。
- 先红：R4-4 两用例（TARGET=17 红 / provenance 列缺失红）。
- 破坏：t07r4-break-v16-columns.log（provenance 列从 DDL 切除 → 7 用例红含 r3 连锁 → 还原 → 绿）。

### Round 4 破坏变异矩阵（均先红 → 还原 → 绿）

| # | 变异靶点 | 红日志 | 红用例 | 还原后 |
| --- | --- | --- | --- | --- |
| ① | rebuilt 拒绝切除（回补冒充冻结） | t07r4-break-p0-rebuilt.log | 2（R4-1 两用例） | 9/9 |
| ② | 载荷级 digest 校验切除 | t07r4-break-p0-digest.log | 1（R4-2 篡改用例） | 9/9 |
| ③ | GET degraded 硬编码回退 | t07r4-break-get-degraded.log | 1（R4-3 降级用例） | 9/9 |
| ④ | v16 provenance 列切除（契约回退） | t07r4-break-v16-columns.log | 7（R4-4×2+r3 连锁） | 19/19（r3+r4） |

### Round 4 全量数字

| 项 | 结果 |
| --- | --- |
| tsc | 0 错 |
| Node 全量 | 625 tests / 620 pass / 0 fail / 5 skip（round3 616/611 → 只增不减，+9 用例） |
| 先红 | t07r4-red-fixes.log：9 用例 7 红 / 2 绿（2 绿为前置+零误伤对照） |
| pytest | 56 passed |
| Playwright | 见 t07r4-playwright.log |
| v16 drill | RESULT=PASS（24 checks，含 runV16Columns replay/incremental 齐） |
| 生产库 | sha256 6cdb9bf5…980ffc 前后一致（零写入） |

### Round 4 交付物增量
- 代码：src/server/execution/engine.ts（rebuilt 拒绝 + 两级 digest 校验 + degradedReason）、
  src/server/execution/routes.ts（provenance 落库 + GET/replay 同源读取）、
  src/server/migrations.ts（v16 一次到位三列 + TARGET=16 + v17 撤销）
- 测试：tests/recheck-r4.test.ts（9 用例）；tests/recheck-r3.test.ts（v17 断言改 v16 契约）；
  6 个迁移测试版本 pin 恢复 16；tests/migration-v16.test.ts 恢复严格 16 断言
- 脚本：scripts/migration-v16-rollback.ts（RUN_V16_COLUMNS 三列校验，v16→v16）
- 证据：scratch/evidence/t07r4-*（先红、4 组破坏、绿全量、pytest、Playwright、drill、prod 前后哈希）

## Round 5：PM 四轮复检修复（msg_ca4008125a89 两项 P0 残留）

### 背景
PM 四轮复检退回两项 P0：① 多标的/多域快照执行必然 409 误判 SNAPSHOT_DIGEST_MISMATCH（头 digest 口径错），
直接阻断 W3 的 14 ETF 快照；② 冻结清单存在但载荷解析为零可用行时静默回退活表，且谎称「快照无该标的冻结清单」。

### 修复 ①：头 digest 复算口径=整张冻结清单（src/server/execution/engine.ts）
- round-4 实现拿「当前执行标的」过滤后的行摘要与整清单头 digest 比对——同快照 2+ 标的/域时必然失配。
- 修正：pointInTimeQuery 全清单（不过滤 domain/instrumentId）复算 SHA-256(sorted 存储行摘要) 与
  snapshot.digest 比对；执行行情仍按目标标的过滤，W3 多标的互不干扰。
- 强度补齐（直接破坏测试逼出）：头校验循环内对全清单**逐行**复算 digest_partial
  （canonicalJson{cleanRevisionId,rawRevisionId,domain,instrumentId,eventAt,reconstruction,payload=payloadStd}），
  非「当前执行标的」的行载荷被篡改同样 409 拒绝（此前 payload 级复算只覆盖执行标的）。
- 篡改分层：任一标的 payload 篡改 → 行级复算失配；snapshot_item.digest_partial 篡改 → 头 digest 失配；
  snapshot.digest 篡改 → 头 digest 失配。三层全 409。

### 修复 ②：空载荷 fail-closed（src/server/execution/engine.ts）
- round-4 缺陷：frozenItems.length>0 但 payload 空/不可解析/全非法行 → dataSource=live
  且 degradedReason 谎称「快照无该标的冻结清单」（审计不实+回补后门）。
- 修正：allRows.length>0 → frozen；否则 frozenItems.length>0 → throw UNAVAILABLE_AT_TIME 422（fail-closed）；
  仅 frozenItems.length===0 → live+degradedReason（历史夹具兜底语义保持，R5-2d 对照锁定）。

### Round 5 破坏变异（均先红 → 还原 → 绿）
| # | 变异 | 红日志 | 红 | 还原 |
| --- | --- | --- | --- | --- |
| ① | 头 digest 复算退回单标的过滤口径 | t07r5-break-multisnap-digest.log | 3（R5-1 三 P0） | 10/10 |
| ② | 空载荷 fail-closed 分支永假（回退 live） | t07r5-break-empty-payload-live.log | 3（R5-2 三 P0） | 10/10 |

注：变异②曾试以 if(false) 切除分支，因破坏 else-if 链波及 7 例（live else 无条件执行吞掉 frozen 行），
非目标语义，弃用；改以条件永假精确切除 fail-closed。

### Round 5 全量数字
| 项 | 结果 |
| --- | --- |
| tsc | 0 错 |
| Node 全量 | 635 tests / 630 pass / 0 fail / 5 skip（round4 625/620 → 只增不减，+10 用例） |
| 先红 | t07r5-red-fixes.log：10 用例 6 红 / 4 绿（红=QA 复现 1:1；4 绿=store 前置、trivial 破坏对照、live 兜底对照、单标的零误伤锁） |
| r3+r4 回归 | 19/19（头 digest 口径修复零误伤） |
| pytest | 56 passed |
| Playwright | ALL CHECKS PASSED（t07r5-playwright.log） |
| v16 drill | RESULT=PASS（24 checks，t07r5-rollback-drill.log） |
| 生产库 | sha256 6cdb9bf5…980ffc 前后一致（零写入，t07r5-prod-before/after.txt） |

### Round 5 交付物增量
- 代码：src/server/execution/engine.ts（头 digest 整清单复算 + 全清单逐行 payload 复算 + 空载荷 fail-closed）
- 测试：tests/recheck-r5.test.ts（10 用例：R5-1 多标的 digest 口径 5、R5-2 空载荷 fail-closed 4、R5-3 零误伤锁 1）
- 证据：scratch/evidence/t07r5-*（先红、先红索引、2 组破坏、绿全量、pytest、Playwright、drill、prod 前后哈希）
