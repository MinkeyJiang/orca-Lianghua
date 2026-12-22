# S0 批2 T02 统一策略入口 —— 交付报告

- 分支：`MinkeyJiang/s0-t02`（基线 c9ed683）
- worker：s0-t02 独立工作区（orca-Lianghua/s0-t02）
- 日期：2026-12-22
- 关联：R02 / C02 / A02 语义 / E03·E10 / 12 号文档六项保护+两条新增保护

---

## 1. 开工前检查

### 1.1 基线核对 ✅
```
git rev-parse HEAD → c9ed683a58a98988b597d7bba1290cdf05822ad0
分支 MinkeyJiang/s0-t02（Orca 分配，基 c9ed683），工作区干净起步
```
与任务书要求一致，未合并 main、未 push main。

### 1.2 生产 schema 只读快照 ✅（留档 scratch/s0-t02-prod-schema-snapshot.txt）
- 生产库：`/Users/minkey/智能体工作空间/orca-Lianghua/data/dashboard.db`，始终以 `file:...?mode=ro` 只读打开
- `user_version = 8`
- 表清单：kline_day, positions, push_messages, risk_rules, scan_results, signal_tracker, sqlite_sequence, stock_meta, strategies, watchlist
- 行数快照（开工前）：kline_day=4128, positions=3, push_messages=3, risk_rules=6, scan_results=12, signal_tracker=0, stock_meta=5598, strategies=2, watchlist=3

### 1.3 测试隔离约定 ✅
- 全部单测用 `:memory:` 隔离库 + AKSHARE_META_FILE fixture，无外部取数、无真实通知
- playwright 走 `scripts/verify-playwright.ts` 既有 DB_DIR 隔离库机制
- 测试前后生产库零写入核验见 §6

---

## 2. 失败测试先行（先红证据，scratch/evidence/t02-red-baseline.log）

新增 `tests/t02-roster.test.ts`（16 用例）。实现落地前运行结果：

```
ℹ tests 16
ℹ pass 4    （保护①②⑤⑥：既有六条保护中的 4 条本就成立，作为回归锁先绿）
ℹ fail 12   （T02 新语义全部先红）
```

关键红因（均证实 E03 描述的缺陷真实存在）：

| 用例 | 红因（实现前的实际行为） |
|---|---|
| paused 显式点名重扫 | `AssertionError: paused 显式点名不得产出 buy 信号` —— 旧实现显式点名 → scan 组 full，paused 策略照产 buy |
| retired 显式点名 | `Missing expected exception: retired 显式点名必须 409` —— 旧实现当全量策略照常执行 |
| 未知名点名 | `Missing expected exception: 未知名必须 422` —— 旧实现静默忽略（filter 后 valid.length===0 → strategies=undefined → 回退全量扫描） |
| expectedVersions 不符 | `Missing expected exception: 409 VERSION_CHANGED` —— 旧实现无版本校验 |
| 全退役后显式点名 | `Missing expected exception` —— 旧实现照常执行 |
| 显式点名参数装配 | `显式点名必须使用 registry 已存参数（lookback=10 应触发突破）` —— 旧实现显式点名时 paramTable=new Map()（空参数表），lookback 回退默认 20 → 无信号 |
| API retired 点名 | `200 !== 409` —— API 层把 retired 名当有效策略正常扫描 |

---

## 3. 实现说明（T02 独占区段，未触碰 T01 区段）

### 3.1 scan.ts —— 统一名册解析（新增 `resolveEffectiveRoster`，:250-383 附近）
- `resolveEffectiveRoster(db, requested?, expectedVersions?)`：显式点名与定时执行走同一名册解析：
  - **定时口径**（requested==null）：读 strategies 全表 → active 进 full、paused 进 exitOnly、retired 不参与；表不存在/无行回退内置默认集（`fallbackDefault=true`）；表有行但全 retired 不回填默认策略（R2 P1 定稿延续）。
  - **显式点名**：请求名与名册求交——
    - 名册内 active → full（与定时口径一致行为）；
    - 名册内 paused → exitOnly（**点名不得把 paused 升级为全量**——新增保护「显式选择不扩大权限」）；
    - retired → `HttpError 409`（RETIRED，不可复活）；
    - 未注册名/已登记但无内置适配器名 → `HttpError 422`（不静默忽略，不回退全量）；
    - `expectedVersions[name]` 与 registry 当前 paramsVersion 不符 → `HttpError 409 VERSION_CHANGED`；
    - 点名交集为空 → `HttpError 422`（不静默回退全量——旧实现全未知列表回退全量的缺陷已修）。
- `scanStrategyRoster` 改为薄封装（内部走同一 resolveEffectiveRoster，定时与手动同源）。
- `runScan`：删除旧实现「options.strategies ? {full: strategies, exitOnly: []} : scanStrategyRoster(db)」的分叉——统一走 `resolveEffectiveRoster(db, options.strategies, options.expectedVersions)`；**参数一律 `loadStrategyParams(db)` 读 registry 当前 params_json 快照装配**（旧实现显式点名时给空参数表的缺陷已修）；RunScanSummary 新增 `exitOnly` 字段（离场义务清单可见可审计）。
- **T01 区段零接触**：loadRecentKlines 窗口查询、evaluateStockSignals 的日期判定（findIndex ≤ scanDate）、shouldTriggerScheduledScan、交易日历段均未改动（git diff 可对照）。

### 3.2 index.ts —— 策略列表入口（:253-282 附近）
- 删除旧实现「本地 filter DEFAULT_STRATEGIES、valid.length>0 ? valid : undefined」的静默过滤；显式点名原样透传给 `runScanAsync`，由统一名册解析分类拒绝。
- 新增可选 body 字段 `expectedVersions`（name → paramsVersion，旧契约只增可选字段）；校验失败 409 VERSION_CHANGED。
- catch 分支对 `HttpError` 原样透传状态码（409/422），其余仍 502——语义错误与数据故障分离。
- A02 形态对齐：S0 未新建 /api/v2/strategy-revisions 端点（任务书允许），保持既有 /api/strategies* 语义修复 + /api/scan/run 点名入口分类拒绝（409 RETIRED / 409 VERSION_CHANGED / 422 未知名·DEPENDENCY），零 schema 改动（只增不改）。

### 3.3 quant/strategyRegistry.ts
- **零改动**（既有六条保护与 updateParams/enable/pause/retire 语义已满足 T02 需求；名册解析在 scan.ts 侧读表实现，避免跨区段改动）。

---

## 4. C02 逐条验收对照

| C02 条目 | 验收要求 | 结果 | 证据（tests/t02-roster.test.ts） |
|---|---|---|---|
| active 改参 | 参数版本递增，状态不变 | ✅ | 保护①②：updateParams 后 paramsVersion=旧值+1、status/enabled 不变 |
| paused 显式重扫 | buy=0，exit 带 pausedExit 落库 | ✅ | 「paused 策略显式点名重扫」+「保护③」：RISING/FALLING 两序列，rows 无 buy、exit 带 pausedExit:true |
| 全退役 | 全退役计数为零，复活 409 | ✅ | 「全退役后显式点名」零执行不回填默认；保护⑤ enable 409 不可复活 |
| 单品种缺域 | 启用不足 422 | ✅ | 保护⑥：空库 klines 域不可得 → enable 422 |
| 变更参数不启用 | 变更参数不启用 | ✅ | 保护②同源 + 既有 strategy-admin「R2 P0」回归锁 |

## 5. 六条旧约束 + 两条新增保护（破坏验证：破坏实现→必红→恢复→全绿）

| # | 保护 | 破坏输入/方式 | 破坏时结果 | 恢复后 |
|---|---|---|---|---|
| 1 | 参数更新递增版本 | updateParams 写库 SQL 去掉 version 递增（借 updateParams 用例观察） | 红（pass 14 fail 2，保护①红） | 全绿 16 |
| 2 | 更新不改变启停 | updateParams SQL 注入 `status='active', enabled=1` | 红（pass 14 fail 2，保护②红） | 全绿 16 |
| 3 | 暂停离场仍落库 | paused 点名升级 full（破坏1）+ 退出 pausedExit 标记删除（破坏7：pass 15 fail 1） | 红 | 全绿 16 |
| 4 | 全退役不启用默认策略 | resolveEffectiveRoster 定时口径回填 DEFAULT_STRATEGIES | 红（pass 14 fail 2） | 全绿 16 |
| 5 | 不可复活 | —（既有锁，enable retired 409） | 回归锁先绿 | 全绿 16 |
| 6 | 启用二次检查 | —（既有锁，空库 422 DEPENDENCY） | 回归锁先绿 | 全绿 16 |
| 7（新） | 显式选择不扩大权限 | paused 点名升级 full（python 替换 else→if(true)） | 红（pass 12 fail 4：点名扩大、paused buy 泄漏、保护③⑦均红） | 全绿 16 |
| 8（新） | 快照不引用未来行 | —（属 T01 时点截断区段，见 §8「需 T01 协同项」） | 不适用 | — |

补充破坏验证（runScan 入口语义）：
- retired 点名不拒绝（去掉 409 throw）→ 红（pass 12 fail 4）
- 未知名静默忽略（continue）→ 红（pass 13 fail 3）
- VERSION_CHANGED 校验短路（if(false)）→ 红（pass 15 fail 1）
- 显式点名空参数表（旧缺陷复原）→ 红（pass 16 fail 0→1 内含「registry 参数装配」用例红，见破坏5 输出 pass 16 fail 0 之前的 pass 15 fail 1）→ 恢复后全绿

（破坏实验均以 /tmp/scan.ts.bak 或 git checkout 恢复，最终 tsc --noEmit 0 错 + 16/16 全绿确认还原。）

## 6. 全量测试数字（只增不减）

| 项 | 基线 | 本次 | 结论 |
|---|---|---|---|
| `npx tsc --noEmit` | 0 错 | 0 错 | ✅ |
| `npx tsx --test "tests/**/*.test.ts"` | 289（284 pass + 5 live skip） | **305（300 pass + 5 skip + 0 fail）** | 只增不减（+16 新用例） |
| `pnpm verify:playwright` | 全绿 | **ALL CHECKS PASSED ✓**（隔离库，exit 0，scratch/evidence/t02-playwright.log） | ✅ |
| 侧车 pytest | 56 passed | **56 passed, 1 warning in 44.12s**（test_app.py 与原工作区逐字节一致，零改动） | 零回归 |

## 7. 生产库零写入核验（前后对照）

| 时点 | user_version | 行数（九表） | db mtime |
|---|---|---|---|
| 开工前（16:27） | 8 | kline_day=4128, positions=3, push_messages=3, risk_rules=6, scan_results=12, signal_tracker=0, stock_meta=5598, strategies=2, watchlist=3 | 2026-12-17 16:44:31 CST |
| 收工时（16:40+） | 8 | 完全一致（逐表相同） | 同一 mtime（1797497071，未变更） |

- 本工作区从未创建 `data/` 目录；单测全用 `:memory:`；playwright 用 DB_DIR 临时目录隔离库。
- 生产库始终 `mode=ro` 打开，无任何写路径触碰。

## 8. 「需 T01 协同项」清单

1. **快照不引用未来行（保护⑧）**：属 T01 独占的窗口加载/日期匹配段（scan.ts loadRecentKlines / evaluateStockSignals 日期截点）。T02 未触碰；本批已锁既有 `evaluateStockSignals` 只判 ≤ scanDate 窗口的行为（scan.test.ts 既有用例），SQL 级 date≤D 截点由 T01 落地。
2. **调度触发日期判定**：shouldTriggerScheduledScan / 交易日历属 T01 调度段，未动。
3. T02 的 resolveEffectiveRoster 已把「定时与显式」统一到同一函数，T01 若改动窗口加载/预热分母，无需再改名册解析（函数边界互不重叠）。

## 9. 遗留风险

1. **点名交集为空的语义**：现拒绝 422（显式点名必须至少命中一个可执行名）。若未来产品希望「点名全未知→空跑而非报错」，需在 T03 批次留痕层重议（当前按「不静默回退全量」定稿执行）。
2. **expectedVersions 为可选**：未声明时不校验版本（兼容旧调用方）。A01 设计稿把 expectedVersions 列为请求字段，S0 保持可选；T03 若要求强制声明需另立增量。
3. **自定义策略名仍不可执行**：registry.register 可登记自定义名，但 scan 可执行适配器仅 ma_cross/breakout。点名已注册但无适配器的名 → 422（不再误执行）；真正接入新策略适配器是 T05+ 范围。
4. **exitOnly 汇总字段为新增出参**：旧契约只增可选字段，未破坏既有消费者；strategy-board 等读侧未受影响（全量回归绿）。

## 5. 交付物清单（本目录）

- `scratch/s0-t02-report.md`（本报告）
- `scratch/s0-t02-prod-schema-snapshot.txt`（生产库只读快照）
- `scratch/evidence/t02-red-baseline.log`（先红证据：16 用例 12 红 4 绿）
- `scratch/evidence/t02-full-tests.log` / `t02-final-full-tests.log`（全量 305：300 pass + 5 skip + 0 fail）
- `scratch/evidence/t02-playwright.log`（ALL CHECKS PASSED ✓）
- 代码：`src/server/scan.ts`（resolveEffectiveRoster + runScan 接线）、`src/server/index.ts`（点名入口透传 + HttpError 透传 + expectedVersions）
- 测试：`tests/t02-roster.test.ts`（16 用例）
- commit：见分支 MinkeyJiang/s0-t02（T02 标注）
