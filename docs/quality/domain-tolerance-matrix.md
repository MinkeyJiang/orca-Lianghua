# S1-T05-D · 逐域容差与依赖清单矩阵

> 依据 05「多源对账与仲裁」：可比性前置 → 阈值对账 → 冲突处理。
> 本文档是 **引擎常量（`src/server/quality/reconciliation.ts` 的 `RECON_THRESHOLDS`）的对照文档**：
> 以引擎代码为准，文档若与代码不一致，按代码改文档（并在报告中记录差异）。
> ★ 初始阈值未经样本校准（引擎内已标注「★待样本校准」勿删），调整须走 D04 样本校准流程，不在 T05-D 批次内改动。

对照基线：`feat/s1-t05d` @ `t05-c-integrated`（含 T05-A/B/C 全部引擎语义）。

---

## 1. 阈值常量对照表（引擎 `RECON_THRESHOLDS` 逐项）

| 引擎常量 | 值 | 05 出处 | 用途 | 引擎消费点 |
|---|---|---|---|---|
| `intradayTolSec` | 3 | 条款 5（源时间差 ≤3 秒） | 盘中报价两源 `quotedAt` 差超过 3 秒 → 未对齐（不可比，不冲突不误报） | `pairComparable`（`intraday_quote` 域） |
| `intradayDisplayTicks` | 1 | 「一跳展示兼容」 | 盘中差 ≤1 跳：`displayOnly=true`，仅供展示、禁作成交证据，不判冲突 | `compareValues`（`intraday_quote` 域） |
| `closeTickQuantize` | true | 「按合法 tick 量化」 | 收盘/日 OHLC 逐项先按 tick 量化再严格相等；**差一跳=冲突**（无展示容差） | `compareValues`（`close_ohlc` 域） |
| `amountTolAbs` | 1（元） | 「max(1元, 较大绝对额×0.01%)」 | 量额域 `amount` 舍入容差下限 | `compareValues`（`volume_amount`） |
| `amountTolPct` | 0.0001 | 同上 | 量额域 `amount` 相对舍入容差 | 同上 |
| `adjustRelTol` | 1e-6 | 「归一相对差 ≤1e-6」 | 复权因子归一相对差阈值；另事件日/拆分方向必须严格一致（否则直接冲突） | `compareValues` + `reconcileDomain`（`adjust_factor`） |
| `financialHalfUnit` | 0.5 | 「披露精度半单位」 | 财务域容差 = 0.5 × `disclosedPrecision`（缺省 0.01 元） | `compareValues`（`financial`） |
| `valuationAbsTol` | 0.01 | 「估值绝对差 ≤0.01 倍」 | 估值域绝对容差 | `compareValues`（`valuation`） |

引擎内非 `RECON_THRESHOLDS` 的内嵌阈值（同文件，一并对照）：

| 位置 | 值 | 用途 |
|---|---|---|
| `compareValues`·`volume_amount`·`volume` | 50 股（半手） | 股数「显示取整容半单位」；★待样本校准 |
| `createRecoveryTracker` | 60_000 ms / 3 次 | 恢复状态机：连续 3 次失败 → 停 60 秒 → 单请求试探 → 两轮质量通过 → active |
| 网关 `RETRY_BACKOFF_MS`（`sourceGateway.ts`） | [1000, 3000] ms | 网关层唯一重试负责人：退避 1s/3s ±20% 抖动，最多再试 2 次（权限/配额/预算失败不重试） |

---

## 2. 逐域矩阵：可比条件 → 阈值 → 依赖

`ReconDomain` 七个域的完整口径。「可比」= `pairComparable` 链式检查全过；任一对不可比 → 整体记不可比（`comparable:false`，**不写 conflict、不冲突不误报；`researchAllowed:false` + `researchPending:true`**——不可比=未知独立性实质情形，fail-closed 等齐重对账后恢复。主管裁定选项 A @19be071）。

| 域 | 可比性前置（全部满足） | 对账阈值（量化/容差） | 依赖域/依赖清单 | 换算基线（unit_mapping） |
|---|---|---|---|---|
| `intraday_quote`（盘中报价） | 同 instrumentId；同 eventAt 交易日；同 `adjust` 复权基准；同 `session` 会话（集合竞价 vs 连续不互对）；两源 `quotedAt` 差 ≤3 秒 | 价格逐项按 tick 量化后差 ≤ `intradayDisplayTicks`(1) 跳 → `displayOnly`（禁作成交证据）；>1 跳 → 冲突 | 日历（交易日判定，`calendar_meta`）；instrument tick 值（`tick` 由调用方注入，源头=合约元数据 `meta`）；会话标注 | 价格 元；pct-乘百 → ÷100；量 股；额 元 |
| `close_ohlc`（收盘/日 OHLC） | 同 instrumentId；同 eventAt（交易日）；同 `adjust` 复权基准（禁复权价对原价） | **逐项按合法 tick 量化后严格相等**（`closeTickQuantize=true`，无展示容差）；差一跳=冲突 | 日历（eventAt 必须是交易日，否则日历域先拦截）；instrument tick 值 | 价格 元（qfq/none 基准显式）；量 股；额 元 |
| `volume_amount`（量额） | 同 instrumentId；同 eventAt；**同单位**（`unit` 不同 → 不可比，不换算不对账——换算由 A 层 unit_mapping 在清洗时完成，对账层见到的必须是已归一值） | `volume`：差 ≤50 股（半手，显示取整）；`amount`：差 ≤ max(1 元, 较大绝对额×0.0001)；其余键容差 0 | 日历；instrument 最小交易单位（手=100 股换算基线） | 量 股（手 ×100 股）；额 元（千元 ×1000；万元 ×10000） |
| `adjust_factor`（复权因子） | 同 instrumentId；同 eventAt（=复权事件日） | 归一相对差 ≤ `adjustRelTol`(1e-6)；**事件日/拆分方向严格一致**（任一源缺 eventDay 或 splitRatio 方向不一致 → 直接冲突，NaN delta） | `close_ohlc`（复权价=因子×原价的消费方）；元数据（上市日锚定因子 1.0） | 因子 无量纲正因子（上市首日锚定 1.0）；qfq_price 元 |
| `calendar_meta`（日历/元数据/分类） | **不进数值对账**：体系不同不对账，引擎恒判不可比（逐项一致才通过，走覆盖检查而非阈值） | 无数值阈值（`tol=0`）；逐项一致性检查 | ——（自身是其他所有数值域的依赖） | 无数值载荷（trade_dates 日期字符串 / code-name 码表 / is_st 0-1 标志），unit_mapping 空对象=显式口径 |
| `financial`（财务） | 同 instrumentId；同 eventAt（报告期）；同披露口径 | 差 ≤ `financialHalfUnit`(0.5) × `disclosedPrecision`（候选自带披露精度，缺省 0.01 元） | 元数据（报告期日历）；披露精度登记 | 报表原币元；万元登记源 ×10000 |
| `valuation`（估值） | 同 instrumentId；同 eventAt；同口径（总市值/流通口径须一致） | 绝对差 ≤ `valuationAbsTol`(0.01 倍) | `close_ohlc`（价格依赖）+ `financial`（股本/利润依赖） | 倍数（PE/PB 无量纲）；市值元 |

---

## 3. 依赖清单一页图

```mermaid
flowchart LR
  CAL["calendar_meta<br/>日历/码表（依赖根）"] --> IQ["intraday_quote"]
  CAL --> CO["close_ohlc"]
  CAL --> VA["volume_amount"]
  CAL --> AF["adjust_factor"]
  CAL --> FIN["financial"]
  CO --> VAL["valuation"]
  FIN --> VAL
  AF --> CO["close_ohlc（复权价）"]
  META["meta（合约 tick/最小交易单位）"] --> IQ
  META --> CO
  META --> VA
```

要点：
- **`calendar_meta` 是全部数值域的依赖根**：eventAt 非交易日 → 数值域候选应在上游被隔离（`isolated=1`），不进对账。
- **`meta`（合约元数据）** 供给两个关键标量：`tick`（价格量化步长，对账输入）与最小交易单位（手=100 股，量额换算基线）。
- **`adjust_factor` 与 `close_ohlc` 互相校验**：复权因子冲突 → 该标的复权价全部进入待核查，`researchAllowed=false` 随冲突字段走。
- **`valuation` 依赖链最长**（日历→收盘→财务→估值），验收时按链路顺序逐域通过后才可发布资格。

---

## 4. 量纲换算基线（unit_mapping 汇总，A 层清洗时执行）

对账层（引擎）只做**同单位比较**——不同单位在 `pairComparable` 直接判不可比；源单位 → 标准单位的换算发生在清洗层（v11 `unit_mapping` + `unit_raw`→`unit_std`），基线如下：

| 源单位 | 标准单位 | 换算 | 出处（v11 登记行） |
|---|---|---|---|
| 元 | 元 | 恒等 | tencent-tx/daily-kline `price`；eastmoney-push2/quote `price`；ifind/limit-pool `price` 等 |
| 股 | 股 | 恒等 | tencent-tx/daily-kline `volume`；eastmoney-push2/quote `volume` |
| 手 | 股 | ×100 股/手 | A 股一手=100 股换算基线（tencent-tx notes） |
| 千元 | 元 | ×1000 | tushare/daily-kline `amount`（★接前须实样本核对，v0-unauthorized） |
| 万元 | 元 | ×10000 | ifind/limit-pool `amount`（★接前须实样本核对，v0-unauthorized） |
| pct-乘百 | 小数 | ÷100 | eastmoney-push2/quote `pct`；investoday/quote `pct`；limit-pool `ratio` |
| 正因子 | 无量纲 | 恒等（上市首日锚定 1.0） | tencent-tx/factor、tushare/factor |
| 小数 | 小数 | 恒等 | rate/fee 类字段（如税率、费率，直接小数） |
| 空 `{}` | —— | 无数值载荷 | sidecar calendar/meta、tushare/investoday meta（纯码表，显式口径非缺登记） |

---

## 5. 冲突与恢复联动（对照 05 条款）

| 场景 | 引擎行为 | researchAllowed | 落库 |
|---|---|---|---|
| 同族多源（包装/代理同上游） | 单族一票（族内最后候选为代表） | true（展示层须如实标单源） | 无 conflict 行 |
| 无候选（覆盖缺口/源全败） | 不可比 verdict（无任何证据） | **false + researchPending:true（裁定选项 A：无证据不作可研究承诺）** | 无 conflict 行 |
| 多族可比且一致 | 共识值（同值多源返回其一，不取均值） | true | 无 conflict 行 |
| 多族**不可比**（时间不齐/单位不同/会话不同/复权基准不同） | 记不可比 verdict（`comparable:false` + reason），**等齐或记不可比，不冲突不误报** | **false + researchPending:true（T05-D 主管裁定选项 A：不可比=未知独立性实质情形，fail-closed；等齐重对账后恢复）** | 无 conflict 行 |
| 多族可比且超阈 | 冲突三件套：candidates 全集原值并列 + tolerance + delta；不取均值，不删不改旧批次 | **false（冲突字段禁止研究）** | conflict 表（status=open） |
| 连续 3 次失败 | 熔断 cooldown 60 秒，期间取数走缓存（`cache:hit-degraded`）不打源 | ——（取数侧语义） | 网关恢复状态机（进程内） |
| 冷却期满 | 单请求试探 → 成功进 probing → 两轮连续质量通过 → active | —— | 恢复=增量补齐→对账→冻结新快照（T06 接口位）→重算依赖→重新验收发布资格 |

---

## 6. 维护说明

- 本矩阵随引擎常量变更同步更新；PR 修改 `RECON_THRESHOLDS` 或 `pairComparable` 时必须同步改本文件并在报告中说明。
- 阈值样本校准（★标记项）由 D04 批次负责：以 ≥20 个交易日双源实样本回放定标，T05-D 不改值。
- **2026-12-22 修订**：不可比分支 researchAllowed true→false + researchPending（T05-D 主管裁定选项 A，PM 观察项；先红后绿见 `scratch/evidence/t05d-red-ruling-a.log`）。
