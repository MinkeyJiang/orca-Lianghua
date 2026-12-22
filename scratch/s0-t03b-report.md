# S0-T03B 交付报告：批次留痕接线（scan.ts 切 job 表）

> 任务书：`spec-s0-t03b.md`（集成裁定 10 条照办）。分支 `integration/s0-wave1`，基线 `bf5e82b`（tag s0-v9-integrated，含 T01 9217251 + T02 52be12e + T03D 4dc26fc）。
> 本批交付：scan 调度与写库切 v9 job 表 + signal-tracker/postclose 按批次事件认领 + v2 API 三条 + T01/T02 联动两条。

## 1. 裁定项 10 条落地说明（逐条）

| # | 裁定 | 落地 |
|---|------|------|
| ① | 一策略一 job，不建聚合表，runKey 前缀归组 | `ensureJobsForRun`（scanJobs.ts:231）对每策略各建一行 job，`buildRunKey`（scanJobs.ts:204）六要素 `date|scan|full|revN|snapshot指纹|rule摘要`；同 runKey 同 attempt 幂等返回原 job。无 job_revision 聚合表。 |
| ② | 非 legacy 修订 params_version 禁 NULL | `ensureJobLedgerConstraints`（scanJobs.ts:112）建部分唯一索引 `idx_strategy_revision_registry_pv_not_null ON strategy_revision(params_version) WHERE legacy=0 AND params_version IS NULL`（scanJobs.ts:101）。**未改 quant/strategyRegistry.ts**（索引兜底拒绝，红线遵守）。 |
| ③ | 修订唯一键维持 UNIQUE(name, params_version) | 沿用 T03D v9 迁移原 schema，未动。 |
| ④ | 计数在 job 聚合 | `commitJobEvents`（scanJobs.ts:455）聚合 signals/exits/uniqueSecurities，`completeJob`（scanJobs.ts:383）终态一次写入 count_planned/excluded/evaluated/missing/failed；signal_event 行零计数桶。 |
| ⑤ | 事件 revision_id = job.strategy_revision_id | commitJobEvents 写事件一律取 `job.strategy_revision_id`（scanJobs.ts:484），不接调用方值；t03b 测试断言逐事件 revision 一致。 |
| ⑥ | decision.reasons/risk_flags 保持 JSON 数组 | 未动 decision 表（T04 范围），本批零写入 decision。 |
| ⑦ | exit_obligation 部分唯一索引 | `ensureJobLedgerConstraints` 建 `idx_exit_obligation_open_signal ON exit_obligation(signal_id) WHERE status='open' AND signal_id IS NOT NULL`（scanJobs.ts:105）。本批不写 exit_obligation 行（T04）。 |
| ⑧ | job 七态枚举 + not_run 查询视图 | 七态沿用 T03D CHECK；`jobStateForDate`（scanJobs.ts:600）无 job → `not_run`（仅查询视图，不入枚举），GET /api/v2/jobs/by-date/:date 输出。 |
| ⑨ | attempt 从 0 起，parent=根 job，跨日新 runKey | `retryExpiredJob`（scanJobs.ts:326）新 attempt 行 parent_job_id=rootJobOf（scanJobs.ts:311）；runKey 含市场日，跨日必然新键。 |
| ⑩ | outbox topic 本批只定 scan_signal | `claimPostcloseForJobs`（postclose.ts）写 outbox 仅 topic='scan_signal'，event_id=`postclose:<date>:<jobId 排序集>`；未加新 topic。 |

## 2. C03 逐条验收对照

| C03 条目 | 验证方式与结果 | 证据 |
|---|---|---|
| 两个工作进程认领同一键 → 只有一份提交 | 测试：worker A 认领后 worker B claimJob 返回 null（租约+CAS），B 不提交；commitJobEvents 租约校验（completeJob scanJobs.ts:393）二次拒绝。 | t03b-job-wiring.test.ts「两 worker 同键」用例绿 |
| 完整零命中只调度一次（succeeded-0） | 测试：零命中 runScan 后 job state=succeeded、counts 全 0；同 runKey 幂等不重跑；无 job 日期 jobStateForDate=not_run（succeeded-0 ≠ not_run）。 | 同文件 C03-2 用例 |
| 重跑一策略，另一策略与旧跟踪仍可查 | 测试 C03-3：单策略重跑=新 attempt（parent=根）；另一策略 job/signal/旧行原样；signal-tracker 旧行未动。 | 同文件 C03-3 用例 |
| 崩溃可恢复（lease 过期新 attempt） | 测试：running+租约过期 → retryExpiredJob 建 attempt=1 新 job（parent=根，原 job 置 interrupted）；claimJob 拒绝未过期租约。 | 同文件崩溃恢复用例 |

## 3. 破坏验证矩阵（每行：破坏方式 + 注入点 文件:行）

| 破坏注入点 | 被破坏的防线 | 预期表现（已测） |
|---|---|---|
| scanJobs.ts:283 claimJob 租约/CAS（:293 租约在期判断、:301 UPDATE 带旧 state_revision 条件） | 两进程同键并发 | 后到者 claim=null 不提交（C03-1）；旧 worker 提交被 completeJob:393 租约校验 409 |
| scanJobs.ts:383 completeJob :401 CAS WHERE state_revision | 旧 worker 覆盖新推进 | res.changes=0 → 409「CAS 失败」 |
| scanJobs.ts:455 commitJobEvents 事件对账 | planned ≠ excluded+evaluated+missing+failed | CHECK 约束回滚（实现期实测触发过，见 §6 缺陷修复）；committed 计数=事件聚合，事件不虚造 |
| scanJobs.ts:455 commitJobEvents :482 eventExists | 事件重复投递 | 同 (job_id, code, strategy, event_type, judgement) 幂等跳过 |
| scanJobs.ts:525 markLegacyScanResults :531 NOT EXISTS | v8 旧行漏标/误标 | 幂等（二次 0 行）；新批次行（有 signal_event）永不标 legacy |
| scanJobs.ts:548 appendScanResults :558 WHERE NOT EXISTS 去重 | 同批次重复写行 | 同 (date, strategy, code, legacy=0) 去重不膨胀；历史批次行保留（裁定 A） |
| scanJobs.ts:112 ensureJobLedgerConstraints :101/:105 部分唯一索引 | 裁定②/⑦ 违规写入 | NULL params_version 非 legacy 修订 / 重复 open 义务被索引拒绝 |
| signal-tracker.ts:135 INSERT OR IGNORE | 同事件重复登记 | UNIQUE(code, signal_date, strategy) 幂等；registerSignalsFromJobEvents 按事件驱动，重复投递 0 新增 |
| postclose.ts:164 outbox event_id 查重 + :170 INSERT | 同日粗跳过 | 同批次重复认领 claimed=false；同日新批次新事件可发 |
| index.ts:264-283 expectedVersions 校验 | 畸形值静默丢弃 | 非对象/空名/非正整数 → 422 INVALID_EXPECTED_VERSIONS |
| scan.ts effectiveWindowOf（scan.ts:537） | 长参数恒 warmup_insufficient | slow=120 → 窗口 121，零 warmup_insufficient（测试端到端断言） |

## 4. 测试与核验数字

| 项 | 基线 | 交付 | 结论 |
|---|---|---|---|
| tsc --noEmit | 0 错 | 0 错 | ✅ |
| Node 全量 | 327=322 pass + 0 fail + 5 skip | **340=335 pass + 0 fail + 5 skip**（新增 t03b 13 用例） | ✅ 只增不减 |
| pytest（sidecar） | 56 | **56 passed**（44s） | ✅ |
| Playwright 隔离库 | 全绿 | **ALL CHECKS PASSED**（1m1s，隔离库） | ✅ |
| 生产库零写入 | uv=8；9 表行数+SHA-256 见 t03b-prod-before.txt | after 与 before **完全一致**（SHA-256 3c943d05…ec64、行数全同、无 v9 表），见 t03b-prod-after.txt | ✅ 零写入 |

**先红证据**：`scratch/evidence/t03b-red-full.log`（13 用例 12 红）+ 12 个逐用例红日志 `t03b-red-<hash>.log` + 索引 `t03b-red-index.md`。
**QA 联动**：expectedVersions 畸形 422（index.ts:264-283）已固化用例；T01 联动 effectiveWindowOf 已固化端到端用例。

## 5. 实现清单（文件级）

- **新增** `src/server/scanJobs.ts`（~660 行）：job 台账全套（修订/索引/runKey/建 job/认领/重试/终态/事件提交/legacy 标注/追加写/查询视图/单策略重跑）。
- **修改** `src/server/scan.ts`：runScan 接线（建 job→认领→事件提交→追加写）；`effectiveWindowOf` 导出（T01 联动）；无行情/预热不足计入 missing 对账；legacy 库（strategies 表缺失回退 DEFAULT 旧契约）降级仅扫描不建 job；DELETE FROM scan_results 整批删插退役。
- **修改** `src/server/signal-tracker.ts`：新增 `registerSignalsFromJobEvents(date, jobId)`——按 signal_event candidate 事件登记，同事件幂等。
- **修改** `src/server/postclose.ts`：新增 `claimPostcloseForJobs(date, jobIds)`——outbox event_id 批次认领，同批次不重发，新批次可发。
- **修改** `src/server/index.ts`：v2 三路由（POST /api/v2/scan-jobs、GET /api/v2/jobs/:id、GET /api/v2/jobs/by-date/:date）+ expectedVersions 422 + 补 getDb 导入。
- **修改** `tests/strategy-admin.test.ts`（一处，见 §6 缺陷修复 3）。
- **新增** `tests/t03b-job-wiring.test.ts`（13 用例）。

## 6. 实现期缺陷修复记录（自查自纠，非交付阻塞）

1. **对账缺口**：停牌股（无行情）直接 continue 无事件、预热不足事件未计 missing → planned 对账不平（CHECK 约束回滚）。修复：两类均补 missing 事件+计数（scan.ts 信号判定循环）。
2. **legacy 库崩溃**：strategies 表缺失（回退 DEFAULT 旧契约）时 ensureJobsForRun 查表抛错。修复：捕获 `no such table: strategies` 降级仅扫描（job 不可归属不虚造），其余异常照常上抛。
3. **旧断言适配新语义**（协调者裁定 A：追加语义保留历史批次行）：strategy-admin.test.ts:198 旧断言按「同日删插」写且读已废弃的 `r.signal_json` 原始字段，扫到 s1 历史 buy 行而红。收窄到新批次断言（保持逐字段强度）+ 新增「s1 历史行重扫后仍可查」断言（C03 旧行可查半条）。改动理由：测试适配 E04 新语义，非削弱。

## 7. 遗留风险

1. 生产库仍在 v8，v9 迁移上线时（部署侧 runMigrations）才建六表；本批所有 v9 逻辑在迁移后生效，未迁移库自动走 legacy 降级路径。
2. signal_tracker 按 (code, signal_date, strategy) 唯一：同日同股同策略跨批次仍一行（跟踪按信号唯一口径，可接受；事件级追溯走 signal_event）。
3. snapshot_id 本批用运行时指纹（任务书允许），真实快照 ID 留 T04/后续。
4. v2 API 的 scope 字段收了但本批只支持 full 扫描（runScan 现状），scope=partial 语义留 T04。
5. 测试适配说明：strategy-admin.test.ts 一处断言收窄（§6.3）与 scan.ts 对账补齐（§6.1）均为实现期发现，属基线回归修复（非新用例），未单独留红日志。
