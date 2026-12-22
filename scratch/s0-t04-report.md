# S0-T04 交付报告：风控及发布门禁（decisionGate）

> 任务书：`spec-s0-t04.md`（S0 最后开发批）。分支 `feat/s0-t04`（基 46e0caf = integration/s0-wave1，含 T01+T02+T03D+T03-B）。
> 基线数字：tsc 0 错；Node 340=335 pass+0 fail+5 skip；pytest 56。

## 0. 批内设计裁定（主管批准，报 QA 按 v10 验）

**schema 版本演进 9→10**：decision 表 `signal_id` 由 NOT NULL 放宽为可空 + 新增 `source` 列（出口维度审计）。
- 理由：四类出口（advice/strategy-board/postclose/index 通知）的决策上下文只有 scan_results 行（历史批次/存量行无 signal_event），统一门禁决策必须可落库（A04「拒绝也是可读决策」+ C04「被拒候选落待办可查」）；NOT NULL 是 T03D 建表时的保守假设，放宽符合 07 A04 设计本意。
- 实现：v10 迁移（migrations.ts:608）标准 12 表重建法（decision_v10→copy→drop→rename），事务内幂等，存量行与 signal_event 关联零丢失（升级夹具断言：migration-v9.test.ts「v10 升级」用例）。
- 老用例版本字面量断言随版本推进更新（q2/postclose/migration-v9 系列逐处注明「T04 批内裁定 9→10（主管批准）」），测试只增不减语义保留。

## 1. fail-open 修复点清单（E05）

| 注入点（文件:行） | 原 fail-open 行为 | 修复后（fail-closed） |
|---|---|---|
| decisionGate.ts:105 `readRiskRulesForGate` | 出口链路（advice.ts 风控标注 try/catch 吞异常；scan.ts safeRiskRules 表异常→空数组=不带标注但信号照发） | gate 直接查 sqlite_master 判表存在性：表不存在/读取异常/空集 → 一律「规则集不可用」拒绝发布（不回退默认集放行，不继承 listRiskRules 的默认集兜底） |
| risk.ts:217-223 `listRiskRules` | 表缺失回退默认规则集（旧契约「新库初始化场景」） | gate 不经此路径（直接查表存在性）；risk.ts 原语义保留（scan 标注链路不受影响，不属 T04 出口层） |
| decisionGate.ts:190 `validationValid` | 无（原路径无 validation 校验，任何 buy 均可发布） | validationId 缺失/失配 → 拒绝（S0 资格口径） |

## 2. 四类出口接线对照（C04 主体）

| 出口 | 接线点（文件:行） | 缺依赖注入 → 行为 | 决策落库 source |
|---|---|---|---|
| GET /api/advice 强买（buildAdvice） | advice.ts:270 `decideEntry`（validationId 由 lookupValidationFor 按标的定位，无登记→null→拒） | 风险表 DROP → 强买条目不发布（items 无该股），卖出/减持档不受否决保留 | `advice` |
| GET /api/strategy-board 推荐（buildStrategyBoard） | strategy-board.ts:147 `decideEntry` | 北交所 buy → 不进推荐列表，其余策略正常 | `strategy-board` |
| postclose 站内速递（buildPostcloseContent→buildAdvice） | postclose.ts:75 strong 取自 gate 后 items；generateAndStorePush（:181）与 claimPostcloseForJobs（:168）经同一内容链路 | 风险表 DROP → 强买明细不出现、计数强买=0、速递不崩 | `advice`（经 buildAdvice）+ 通知路径 `index-notification` 经 force 刷新同链路 |
| index.ts 通知+强制刷新（POST /api/push/refresh） | index.ts:622→generateAndStorePush→buildPostcloseContent→buildAdvice（gate 在链路内，强制刷新不可绕过） | 风险表 DROP + force=true → 产物无强买明细；listPushMessages 逐条断言 | 同上 |

- 统一否决验证：t04-decision-gate.test.ts 出口 1-4 用例（四类出口注入缺依赖 → 发布数=0 且 decision 表 allowed=0 行 ≥1）。
- **待办落库可查**：decision 表（allowed=0）+ `GET /api/v2/decisions/pending`（index.ts:666，被拒候选含 reasons/exitPending/source）；单条 `GET /api/v2/decisions/:id`（index.ts:648，200 allowed=false / 404 DECISION_NOT_FOUND）。

## 3. fail-closed 四硬规则（decisionGate.ts decideEntry）—— strict 口径（PM 复检版）

> **修订记录（2026-12-22 PM 复检退回）**：本节硬规则 2 首版为「标注不拒绝」收敛，PM 复检裁定不通过：12 号文档 C04 明确把行业缺失与缺风险表/北交所/失配证明列为一致否决；没有行业源时更应拒绝而不是放行（保守安全）。已撤销收敛、恢复字面 strict，并补四出口行业缺失先红测试（§6-b）。首版口径仅存于本节历史说明。

1. **风险规则读取失败/为空**（readRiskRulesForGate）：拒绝 + reason。
2. **行业缺失 → 拒绝（strict）**（decideEntry 硬规则 2 段）：sector 解析顺序 = 调用方显式传入 > `stock_meta.sector` 列（真实行业源落地后的列，`lookupSectorForGate` 动态探测，列缺失/值为空/表异常都算缺失）→ 都无即缺失，`reasons.push("行业缺失：行业(sector)不可得…fail-closed 拒绝发布，不虚造")`；缺失事实同时记 riskFlags（missingData）。**weightPercent（仓位权重）对非持仓候选不可得，不虚造也不单独构成拒绝**（若拒则强买链路永不可发布，与 PM「夹具补行业数据即可放行」的指令一致）；权重缺失仅由单票/板块规则评估时 skip 标注。PM 认可的连带影响：夹具里无行业数据的非持仓股会因此恒拒（S0 保守安全），放行样例需补行业数据（tests/*/seedSectorMeta、verify-playwright 夹具同此口径）。
3. **北交所标的**（isForbiddenBoard + BJ 前缀双保险）：拒绝，覆盖每条出口路径（不只 scan 过滤）。
4. **validationId 缺失/失配**：拒绝（S0 资格口径=设计意图：无有效验证证明的新入场通知一律拒绝；D02 四门槛完整版留后续）。验证登记协议：`registerValidation`（内存+decision 表持久双通道）+ `lookupValidationFor`（出口按标的定位）。

## 4. 离场单列（decideExit，decisionGate.ts:266）

- 可判定离场（hasData=true）不受 gate 否决、保留发布（allowed=true，不校验 validationId）。
- 数据不足离场 → allowed=false + **exitPending=1** 落 decision 表（独立离场待办可查：pending 队列按 exit_pending=1 过滤）。
- scan.ts 的 exit 信号路径（T03-B 已验收区段）不强制 validationId（gate 在出口层，不重判扫描）。

## 5. 历史内容标原状态

- `buildRecommend`（advice.ts:338）：每条历史 buy 信号过 gate，allowed=false 条目标 `eligible:false` + `eligibilityNote:"无资格：未通过发布门禁（历史存档，不作为可行动推荐）"`——条目仍可查（只读存档），统计新增 `totalEligible` 区分资格口径。
- 前端 recommend 页（src/public/recommend.html）：无资格行灰化 + 「无资格 · 历史存档」徽章 + 移除可行动跳转链接；有资格行显式「可行动」徽章（文案级最小改动）。
- 重放历史不发今天通知：postclose 内容按当日 gate 结果现算，历史日期查询显式标注不可回溯（原语义保留）。

## 6. 决策日志 schema 说明（v10 后 decision 表）

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER PK | decisionId |
| signal_id | INTEGER NULL（v10 放宽） | REFERENCES signal_event(id)；批次扫描决策挂事件，出口级决策 NULL |
| policy_id | TEXT NOT NULL | 风险规则摘要 `risk-rules:<digest16>` / `exit-obligation` |
| validation_id | TEXT NULL | 验证证明 ID（缺失=拒绝的 S0 口径） |
| risk_flags | TEXT NOT NULL DEFAULT '[]' | JSON 数组（A04 语义不关系化） |
| allowed | INTEGER 0/1 | 拒绝也是可读决策（0 行落库可查） |
| reasons | TEXT NOT NULL DEFAULT '[]' | JSON 数组，逐条拒绝原因 |
| exit_pending | INTEGER 0/1 | 数据不足离场待办标记 |
| decided_at | TEXT NOT NULL | 决策时间 |
| trace_id | TEXT NULL | 追踪 ID（出口自带 `advice:<date>` 等） |
| source | TEXT NULL（v10 新增） | 出口维度审计：advice/strategy-board/postclose/index-notification/exit/recommend-history |

新索引：idx_decision_source（source, decided_at）、idx_decision_pending（allowed, exit_pending, decided_at）。

## 7. 破坏验证矩阵（每行：破坏方式 + 注入点 文件:行）

| 破坏注入点 | 被破坏的防线 | 预期表现（已测） |
|---|---|---|
| DROP TABLE risk_rules（出口用例注入） | 硬规则 1 | readRiskRulesForGate（decisionGate.ts:105）判表不存在 → 拒绝；四出口发布数=0；decision 落 allowed=0 行 |
| validationId 传 "not-exist"（gate 用例） | 硬规则 4 | validationValid（decisionGate.ts:96）失配 → 拒绝 |
| validationId 不传（出口默认） | 硬规则 4 | 缺失 → 拒绝（S0 全出口默认拒绝——设计意图） |
| code="BJ873001"（gate/board 用例） | 硬规则 3 | isForbiddenBoard+BJ 双判（decisionGate.ts:199）→ 拒绝且不进推荐 |
| decideExit hasData=false（离场用例） | 离场队列 | exitPending=1 落库，可查（pending API） |
| gate 后手工 pushItem 绕过（advice.ts:270 后无绕过路径） | gate 唯一裁判 | 强买条目仅在 gate.allowed 后 push；board 推荐 :147 后 continue；postclose strong 取自 gate 后 items；force 刷新走同链路 |
| decision 表 v9 NOT NULL（v10 升级用例） | 待办落库 | v10 放宽后出口级决策可落库；存量行保留、外键检查通过 |
| 复跑迁移（v10 幂等） | 迁移幂等 | fullState 前后零变化（schema/data/userVersion） |
| GET /api/v2/decisions/999999 | 404 语义 | DECISION_NOT_FOUND |
| expectedVersions 之外出口畸形（沿 T02/T03-B 已锁回归） | 上游闸门 | 全量回归绿（352=347+5） |

## 8. C04 逐条验收对照

| C04 条目 | 验证方式与结果 | 证据 |
|---|---|---|
| 规则读取失败或旧报告失配 → 四类出口发布数均为零 | t04-decision-gate.test.ts 出口 1-4：DROP TABLE risk_rules 后 advice 强买 0 条/board 无该股推荐/速递无强买明细且计数强买=0/force 刷新产物逐条无强买；validation 失配独立用例 gate 拒绝 | t04-green-full.log（11/11） |
| **行业缺失 → 四类出口一致否决（PM 复检 strict）** | t04-decision-gate.test.ts 出口行业缺失用例（2b 段 4 例）：sector=null + 验证有效 + 规则齐备 → advice 强买不发布（离场保留）/board 无该股推荐/速递无强买明细且计数=0/index+force 刷新产物无强买；全部 decision 表 allowed=0 落库可查 | t04-strict-green-full.log（行业缺失 4 例绿） |
| 仍显示可判定离场或数据待办 | 出口 1：卖出档（SH600001 -9%）不受否决保留；离场用例：hasData=true allowed=true、hasData=false exitPending=1 落库；pending API 可查 | 同上 |
| 被拒候选落待办（哪条信号、什么原因） | decision 表 allowed=0 行含 reasons JSON（validationId 缺失/规则不可用等逐条）+ source（哪个出口拒的）；GET /api/v2/decisions/pending 输出 | API 用例断言 200+404（B1 后增 pending 200 HTTP 断言，见 §9b） |
| gate 唯一裁判（含强制刷新/缓存/手动重跑/旧页面） | force=true 走同链路（postclose.ts:181 generateAndStorePush→buildPostcloseContent→buildAdvice→gate）；旧页面历史条目标无资格不作为可行动推荐 | 出口 4 用例 + recommend.html 改动 |
| 六条旧约束+两条新增保护回归 | 全量回归 356=351+5 绿（q2-registry/strategy-admin/scan/signal-tracker 系列含参数递增版本/启停不改/暂停离场落库/全退役不回退/不可复活/二次检查断言原样通过） | 全量绿日志 |

## 9. 全量数字

| 项 | 基线 | 交付 | 结论 |
|---|---|---|---|
| tsc --noEmit | 0 错 | 0 错 | ✅ |
| Node 全量 | 340=335+5 | **357=352 pass + 0 fail + 5 skip**（首版 352；strict 修订 356；QA-B1 修复批新增 N2 权重锁口径用例 1 → 357，只增不减） | ✅ 只增不减 |
| pytest（sidecar） | 56 | **56 passed**（后台实测，见 t04-b1-pytest.log） | ✅ |
| Playwright 隔离库 | 全绿 | **ALL CHECKS PASSED ✓**（B1 修复后复跑，t04-b1-playwright.log；strict 修订后复跑全绿 t04-strict-playwright.log；首版 run1–3 夹具笔误留档） | ✅ |
| 生产库零写入 | uv=8；SHA-256 3c943d05…ec64；9 表行数见 t04-prod-before.txt | after 与 before 一致（t04-b1-prod-after.txt，B1 批复验同值） | ✅ 零写入 |

**先红证据**：`scratch/evidence/t04-red-full.log`（11 用例全红：decisionGate 模块未实现）+ `t04-red-index.md`；绿后存档 `t04-green-full.log`（11/11）。
**PM 复检 strict 修订证据**：先红 `t04-strict-red-full.log`（新增 4 行业缺失用例全红、旧 11 例仍绿）→ strict 实现后 `t04-strict-green-full.log`（全量 356=351+5，行业缺失 4 例绿）；Playwright `t04-strict-playwright.log`；pytest `t04-strict-pytest.log`；生产库零写入复验 `t04-strict-prod-after.txt`（§9 同表）。
**QA 终验 B1 修复批证据**：先红 `t04-b1-red-full.log`（pending HTTP 断言 400!==200 红，复现 QA B1）→ 修复后 `t04-b1-green-full.log`（t04 文件 16/16 绿）+ `t04-b1-node-full.log`（全量 357=352+5）；Playwright `t04-b1-playwright.log`；pytest `t04-b1-pytest.log`；生产库零写入复验 `t04-b1-prod-after.txt`。

## 9b. QA 终验 B1 修复记录（N1/N2 一并处置）

**B1（阻塞，已修复）**：`GET /api/v2/decisions/pending` 被 `/api/v2/decisions/:id` 路由遮蔽（Express 按注册顺序匹配，首版 :id 先于 :666 pending 注册），"pending" 命中 ：id 段被 Number() 判非法实返 400 `INVALID_DECISION_ID`，待办队列端点不可达死代码。
- **修复方案：调整注册顺序（QA 建议一，pending 字面路由注册于 :id 之前）**。选择理由：Express 5（path-to-regexp 8.4.2）不支持 `:id(\\d+)` 内联约束——实测五种内联写法全部编译失败（PathError），收窄必须改 RegExp 路由对象，会连带两处行为变化（params 形态变化；非数字 id 从 400 变 404）；而仅调顺序即可达唯一目的、对既有行为零破坏。防回归不靠注释靠测试：本批新增 pending 200 HTTP 断言 + 非数字 id 400 断言（见下），遮蔽若回退测试必红。
- **N1（pending 零 HTTP 覆盖，已堵上）**：API 用例新增 pending 断言——200 + `data.count`/`data.decisions[].{id,allowed,exitPending,reasons}` 结构 + 被拒候选入队 + `:id` 数字路径 200 不回归 + 非数字 id 400 不回归；先红日志 `t04-b1-red-full.log`（pending 实返 400 !== 200，复现 QA B1）。
- **N2（weightPercent skip 不拒无专项用例，已补）**：新增「sector 有值 + weightPercent 缺失 → allowed=true + riskFlags.missingData 含 weightPercent + decision 落库 allowed=1」专项用例锁口径防回归（实现语义未变，纯测试增强）。
- **复跑数字**：tsc 0 错；Node 357=352+0+5；pytest 56；Playwright ALL CHECKS PASSED；生产库零写入复验 SHA-256 一致（3c943d05…ec64，uv=8，t04-b1-prod-after.txt）。

## 10. 实现清单（文件级）

- **新增** `src/server/decisionGate.ts`（~300 行）：decideEntry（四硬规则）/decideExit（离场单列）/readRiskRulesForGate（fail-closed 读取）/registerValidation+lookupValidationFor（S0 验证协议）/persistDecision（决策落库）/getDecisionRow+listPendingDecisions（查询）。
- **新增 v10 迁移**（migrations.ts:608）：decision 表重建（signal_id 可空 + source 列 + 2 新索引）；TARGET_SCHEMA_VERSION=10。
- **修改** `src/server/advice.ts`：buildAdvice 强买条目过 gate（:270）；buildRecommend 历史资格标注（:338，改 async）。
- **修改** `src/server/strategy-board.ts`：推荐过 gate（:147）。
- **修改** `src/server/postclose.ts`：strong 明细注释标注 gate 语义（内容链路经 buildAdvice 已接 gate）。
- **修改** `src/server/index.ts`：GET /api/v2/decisions/:id + /pending 两路由（B1 修复：pending 字面路由注册于 :id 之前）；/api/scan/summary 适配 async buildRecommend。
- **修改** `src/public/recommend.html`：无资格徽章+灰化+移除可行动链接（文案级，内联 JS 同步加资格列）。
- **修改** `scripts/verify-playwright.ts`：advice/board 夹具注入 validation-registry 持久登记行（纯 SQL，跨进程生效）。
- **测试**：新增 tests/t04-decision-gate.test.ts（11 用例）+ migration-v9.test.ts v10 升级用例；适配 advice/postclose/strategy-board/signal-tracker/q2 版本断言（validationId 注入放行或版本字面量更新，逐处注明理由）。

## 11. 遗留风险

1. 验证登记协议是内存 Map（S0 简化）：进程重启后 lookupValidationFor 全空 → 生产路径全出口默认拒绝（fail-closed 方向正确但偏严）；回测引擎（T07/T08）落地时登记应持久化（outbox/独立表）。
2. ~~上下文缺失（行业/权重）S0 收敛为「标注不拒绝」~~ → **已撤销（PM 复检退回，2026-12-22）**：行业缺失恢复 strict 拒绝（§3 硬规则 2）；行业数据源（stock_meta.sector）本批仍未接入——真实生产数据流下若行业列缺失/无值，新入场通知将全部拒绝（fail-closed 保守安全，PM 认可）；行业源接入属后续批（列已就绪，无需再迁移）。weightPercent 缺失仍为 skip 标注不拒（理由见 §3）。
3. decision.signal_id 可空后，批次决策与出口决策共用表：按 source 区分；signal_event 关联的批次级 gate（T04 未要求）留 S1。
4. postclose 的 source 记为 `advice`（经 buildAdvice 间接决策），index-notification 路径同源：严格区分需在 buildAdvice 加 source 参数透传（本批最小改动未做，审计粒度足够）。
5. v9→v10 迁移重建 decision 表：备份/回退路径沿用 v9 演练结论（表重建在事务内，失败原子回滚）。
6. 验证登记持久行按标的唯一（同标的重复登记会累积多行，取最新 id DESC）：S0 无冲突场景；T07/T08 落地时应加唯一约束（code,strategy）与撤销语义。
