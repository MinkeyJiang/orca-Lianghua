# S1-T05-B 交付报告 · 健康探测与对账仲裁引擎（逻辑层）

- 分支 `MinkeyJiang/s1-t05b`（基线 main@93ca3e7，零合并零 push）
- 交付人：T05-B worker（逻辑层）；并行 A worker 落 v11 迁移（零等待，本批按契约内联夹具自测）
- 日期：2026-12-22

## 1. 交付物与结构

```
src/server/quality/
  types.ts           共享契约类型（CheckType/CheckResult/ConflictRow/ReconVerdict/DomainHealth…）
  fixture.ts         v11 契约表内联 DDL 夹具（仅供单测/hermetic 演示；落库正本=A 的 v11 迁移）
  healthEngine.ts    四级健康检查（accessible/parseable/fresh/quality）+ domainHealth 汇总
  reconciliation.ts  对账仲裁（可比性前置/单源族一票/域阈值/冲突落库）+ 恢复状态机 + 阈值常量表
  routes.ts          A05 独立 router（集成时由主管统一挂载；本批未改 index.ts）
tests/t05b-quality.test.ts   15 用例（先红后绿，基线 357 → 372，只增不减）
scratch/c05-demo.ts          C05 三场景 hermetic 演示脚本（可独立重放）
scratch/evidence/t05b-*      先红/全绿/演示/生产库核验证据
```

- 引擎零外呼：`fetchImpl`/`calendar`/`now`/`db` 全部注入；模块级零全局态。
- 引擎不 import 既有取数文件（scan.ts/akshare.ts/quotes.ts）与 index.ts（红线自检通过）。
- SQLite 单一写入方：本批新写入仅 `source_check_log` 与 `conflict` 两表（夹具内演示亦同）。

## 2. 四级健康检查（healthEngine.ts）

逐级独立记录 pass/fail/unknown 到 `source_check_log`（★HTTP 200 只能证明 accessible）：

| 级 | 判定 | 关键规则 |
|---|---|---|
| accessible | 网络可达+权限+配额 | 显式分类 network/entitlement/quota；**权限失败不重试**（401/403→entitlement，429→quota） |
| parseable | 结构可解析+数值有限 | NaN/Infinity/超界=fail；时间戳/文本字段不进数值检查（防 ISO 串误伤） |
| fresh | 目标交易日+源时间对照 expected_update_at | 缺源时间=unknown 不虚判；历不可得=unknown；午休/节假日用最近应有批次不虚报过期；盘中 >60 秒标旧 |
| quality | 业务约束+覆盖+对账入口 | low≤open/close≤high、量额非负、价格有限正值、有效日期；对账结果由 reconciliation 产生，engine 只消费 |

健康汇总 `domainHealth()`：per-domain {family[], checks[4], freshness, issues[], coverage, singleSource}。
单源如实标注：family.length===1 → `singleSource=true`（展示层据此标「单源仅探索」，PM 口径②）。

## 3. 阈值常量表（reconciliation.ts `RECON_THRESHOLDS`）★初始阈值待样本校准

| 常量 | 值 | 05 阈值表对应 |
|---|---|---|
| intradayTolSec | 3 | 盘中报价源时间差 ≤3 秒同会话；超过 3 秒为未对齐 |
| intradayDisplayTicks | 1 | 不同时间允许一跳仅供展示，禁作成交证据（consensus.__displayOnlyOneTick 标注） |
| closeTickQuantize | true | 收盘/日 OHLC 按合法 tick 量化后逐项严格相等，差一跳=冲突 |
| amountTolAbs / amountTolPct | 1 元 / 0.0001 | 额差 ≤ max(1元, 较大绝对额×0.0001)=舍入差，保留原值 |
| volume 显示取整容差 | 50（半手） | 股数应一致，已知显示取整可容许末位半单位 |
| adjustRelTol | 1e-6 | 复权归一相对差 ≤0.000001，事件日/拆分方向必须一致 |
| financialHalfUnit | 0.5 × 披露精度 | 财务金额按披露精度半单位 |
| valuationAbsTol | 0.01 | 估值绝对差 ≤0.01 倍 |

不可比对账（不冲突不误报）：交易日不一致、单位不同（share vs lot）、复权基准不同（**禁复权价对原价**）、会话不同、盘中源时间差 >3 秒（等齐或记不可比）、日历/元数据/行业分类体系不同（分类体系不同不对账；日历冲突暂停对应市场——本批记 conflict.status=open 由展示层暂停对应市场）。

## 4. 单源族一票与冲突处理

- **单源族一票**：同 upstream_family 多候选取一票（byFamily 注入顺序即优先级）；
  C05-1：两包装同上游不同值 → independentFamilies=1，不产生 conflict，如实标单源。
- **冲突落库**：`conflict` 行含 candidates 全集（原值并列，不取均值不删不改旧批次）+ tolerance + delta；
  status=open；verdict.researchAllowed=false；A05 issues 由 open conflict 派生。

## 5. 恢复状态机（reconciliation.ts `createRecoveryTracker`）

`active → (连续三次失败) → cooldown(60s) → (单请求试探，进行中全节流；冷却未满不放行) → probing → (连续两轮质量通过) → active`；
试探失败/验证轮失败 → 回 cooldown 重计。恢复≠改绿灯：检查点链 = 增量补齐→对账→[T06 冻结新快照接口位]→重算依赖→重新验收发布资格。
C05-3：恢复后重验新批次一致 → 无新冲突；旧批次 conflict 行逐字节原样（不删不改）。

## 6. A05 API（routes.ts，独立 router；信封 ok/degraded/reason/traceId/data）

| 端点 | 语义 |
|---|---|
| GET /api/v2/quality?domain=&asOf= | 200 有数据（冲突/fail/unknown → degraded=true 缓存降级）；503 无可用数据（域无登记源）；data={domain,asOf,family,checks[4],freshness,issues,coverage,singleSource} |
| GET /api/v2/quality/issues/:id | 下钻：candidates 原值并列 + tolerance/delta + researchAllowed=false；400 非法 id / 404 未登记 |
| GET /api/v2/quality/issues?domain= | 域内 open 冲突清单 |
| POST /api/v2/quality/jobs | 只读重检 → 202+jobId（排队不等于成功）；内存队列壳，执行复用 runHealthCheck |
| GET /api/v2/quality/jobs/:id | 重检进度（queued/running/done/failed） |

集成说明：主管在 index.ts `createApp()` 内 `app.use(createQualityRouter({ db: getDb() }))` 一行挂载（或指定挂载点）；本批未改 index.ts。

## 7. C05 三场景演示对照（scratch/evidence/t05b-c05-demo.log，hermetic 可重放）

| C05 场景 | 演示结果 |
|---|---|
| C05-1 两包装同上游 | independentFamilies=1、conflict=无、consensus 取族内一票；单源仅探索口径输出 |
| C05-2 两独立最终收盘差一跳 | conflict 落库 id、candidates 原值并列（tushare 10.2 / tencent 10.21）、researchAllowed=false、issue 已建 |
| C05-3 503 后恢复 | 三败→cooldown、试探节流、两轮质量通过→active；新批次无新冲突、旧批次行逐字节原样 |
| 附 L1 | HTTP 200 但解析失败 → accessible=pass / parseable=fail / fresh=unknown（四级独立可辨） |

## 8. ★契约核对清单（供主管与 A worker 核对）

引擎读写的表/列/枚举（A 的 v11 schema 须保证同名同义）：

**source_registry（读）**：`id, provider, upstream_family, domain, adapter_version, expected_update_at, entitlement_status, budget_ms, timezone, status`
- 读法：`WHERE domain=? AND (status IS NULL OR status='active')`；域汇总用 `upstream_family` 去重。
- 引擎不写此表（登记属 A/登记流程）。

**source_check_log（读写）**：`source_id, checked_at, check_type, result, detail, latency_ms`
- 枚举：check_type ∈ {accessible, parseable, fresh, quality}；result ∈ {pass, fail, unknown}。
- checked_at：ISO 8601 带偏移（如 `2026-12-18T15:30:00+08:00`）；latency_ms 可空（仅 accessible 级填）。

**conflict（读写）**：`domain, instrument_id, event_at, candidates, tolerance, delta, status, resolution, created_at, resolved_at`
- 枚举：status ∈ {open, resolved, waived}（引擎只写 open；resolved/waived 属后续复核流程）。
- candidates JSON：`[{sourceId:number, family:string, values:Record<string,number|null>}]`（原值并列）。
- tolerance/delta JSON：`Record<string, number>`；复权域 delta 存归一相对差，方向违例键为 `eventDirection=NaN`。

**raw_revision / clean_revision（本批引擎未直接读写）**：列名按任务书契约预留；对账输入经
`CleanCandidate` 注入（集成时由取数侧装配 clean_revision → candidates）。引擎不依赖其内部结构。

**A05 路由对 v2 信封的依赖**：ok/degraded/reason/traceId/data + code 字段（错误附 code）。

## 9. 破坏矩阵（注入点文件:行）

| 用例 | 注入点 | 破坏方式 |
|---|---|---|
| L1 四级独立 | healthEngine.ts:208 runHealthCheck（writeLog 四行逐级） | 合并四级为单一「健康」布尔（200 即健康回归） |
| L2/L3 | healthEngine.ts checkParseable/checkQuality | NaN 放行 / 跳过 OHLC 与非负检查 |
| L4 | healthEngine.ts checkFresh（缺 sourceAt 分支） | 缺源时间虚判 fresh |
| L5 | healthEngine.ts classifyAccessFailure + 单请求直达 | 403 进退避重试（fetch 调用数 >1） |
| L6 | healthEngine.ts checkFresh（calendar 注入分支） | 休市按超时报 stale / 历不可得猜周一至五 |
| C05-1 | reconciliation.ts:178 reconcileDomain（byFamily 一票） | 同族互投信任票 → 假冲突 |
| C05-2 | reconciliation.ts 冲突落库段 | 取均值 / 删改旧批次 / researchAllowed 缺席 |
| C05-2b-e | reconciliation.ts:30 RECON_THRESHOLDS | 容差归零（正常差全冲突）或放大（真冲突漏报） |
| C05-3a | reconciliation.ts:315 createRecoveryTracker | 三败不冷却 / 试探节流失效 / 两轮减一轮 |
| C05-3b | reconciliation.ts reconcileDomain + C05-3a | 恢复时重写旧批次行 |
| A05 | routes.ts:42 createQualityRouter | 503 域回 200 / 下钻丢原值 / jobs 返回 200 |

## 10. 自测与证据（S0 固化标准）

| 项 | 结果 |
|---|---|
| tsc --noEmit | 0 错（TSC_OK） |
| Node 测试 | 372 = 367 过 + 5 跳过（基线 357，只增不减；新增 15/15 绿） |
| pytest（侧车） | 56 passed, 1 warning in 44.12s，与基线 56 一致（见 scratch/evidence/t05b-pytest.log；侧车零改动：git status 零侧车文件） |
| Playwright | 本批未动前端与 index.ts，不触发 UI 回归面；见 12 节遗留 |
| 先红证据 | scratch/evidence/t05b-red-index.md（逐用例 15 红 + 整文件 red-full） |
| 全绿证据 | t05b-green-full.log（15/15）+ t05b-node-full.log（372） |
| C05 演示 | t05b-c05-demo.log（hermetic，零网络） |
| 生产库零写入 | t05b-prod-readonly-before/after.txt（SHA-256+行数+mode=ro 核验） |

## 11. 遗留风险

1. **阈值未校准**：RECON_THRESHOLDS 全部为 05 初始值，待真实样本校准（已在常量表注明）。
2. **A 侧 schema 依赖**：引擎 SQL 按契约列名直查；集成时须与 A 的 v11 迁移逐列核对（第 8 节清单）。
   若 A 的 v11 命名有出入，改动面=healthEngine/domainHealth 与 reconciliation/conflict 两处 SQL。
3. **盘中报价一跳兼容的成交证据边界**：`consensus.__displayOnlyOneTick` 语义须由展示层（T05-C/T11）落实——
   引擎只标注，不阻断展示。
4. **jobs 队列壳**：内存队列，进程重启即失（202 语义不受影响）；持久化 job 表留 A05 后续批。
5. **Playwright**：本批零 UI 改动未跑 UI 回归；集成分支统一验证时随主管全量跑。
6. **节假日夹具简化**：测试日历仅 2026-12-25 与周末；真实日历接入（T05-C）后 fresh 级自动获得
   临时调整版本口径。

## 12. PM 口径落实

- ①不接未授权新数据源：引擎 fetch 全注入，单测零外呼；未注册源直接 503（NO_DATA）。
- ②腾讯单源「单源仅探索」：source_registry.family 单一 → A05 data.singleSource=true，
  展示层据此如实标注（domainHealth family 数组即依据）。
