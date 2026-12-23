# S1-T06 — QA 二轮退回修复记录（B1 残留 R1-R4/P5 + N1 可观察化 + §11.4 补用例）

- 任务：task_f4ef8431c211（dispatch ctx_5ebc1d2d9a81）
- 分支：`fix/s1-t06-b1r2-idempotency`（基 `integration/s1-t06@152f6da`，tag t06-b1-fixed）
- 日期：2026-12-23
- 依据：QA 二轮复验报告（/Users/minkey/智能体工作空间/orca-Lianghua/scratch/s1-t06-qa-report.md §11）+ 协调者靶点补充（msg_9d8feb3a16e9）

---

## 一、B1 残留根因与修复

### 根因（QA §11.2 坐实）

首轮修复的 `selectedRevisionIds` 可见性过滤只有 `ingestedAt ≤ decisionAt`，与主流程三条约束不一致：
① publishedAt ≤ decisionAt；② eventAt 市场日 ≤ asOf；③ conflict(open) 整组排除。
且 rebuilt 行（ingested > decisionAt 跨市场日回补，主流程会单列 reconstruction='rebuilt' 进清单）在「选中集」口径下表达为空——同输入复跑比对恒不等 → 重复建头。R1 rebuilt / R2 published 晚到 / R3 未来事件日 / R4 open conflict / P5 API rebuilt 五处实证（各 heads 1→2→3 / POST 201/201）。

### 修复：抽共用谓词 `pointTimeSelection`，主流程与比对同源（消除双处漂移）

store.ts 新增导出 `pointTimeSelection(db, revisionIds, domains, decisionAt, asOf): Map<key, PointTimeSelection>`——完整复刻主流程逐分支语义：

1. conflict(open) 同域同标的 → 整组排除（gap CONFLICT，文案逐字同主流程）；
2. 点时可见：ingestedAt ≤ decisionAt **且**（非空时）publishedAt ≤ decisionAt（主流程 :279-283 同谓词）；
3. 有效区间：eventAt 市场日 ≤ asOf（主流程 :286-289 同谓词）；
4. 可见行非空 → ingested 最新/同刻 cleanId 最大；选中隔离 → 不出行（UNAVAILABLE_AT_TIME）；
5. 可见空 + 更晚入库：跨市场日回补 → 最新回补行 reconstruction='rebuilt' **进清单** + RECONSTRUCTION_ONLY gap（QA R1 关键：rebuilt 行按主流程口径参与比对，不再是「表达为空」）；当日晚到 → 不出行（UNAVAILABLE_AT_TIME）；
6. 无更晚入库行（published 晚到等）→ 不出行（NO_REVISION）。

三处消费同调，双处漂移从结构上消除：

- **store 主流程** freezeSnapshot 分组选择：改为消费谓词（原 72 行分支选择逻辑删除，落库/gap 文案保持逐字一致）；
- **store 幂等比对** selectedRevisionIds：改为谓词的清单集投影（`.filter(cleanId != null)`），即「主流程将写入的清单集」——R1 rebuilt 行天然在内（rebuilt 语义要求 ②：rebuilt 不参与幂等比对 → 落实为 rebuilt 参与「清单集」比对而非被排除，与首冻写库一致）；
- **scan.ts 复用判定**：零改动（首轮已 import selectedRevisionIds，本轮谓词语义升级自动生效）。

`visibleCleanIds`/`itemCleanIdCount` 旧辅助已不被幂等路径引用（保留导出面不变）。

## 二、N1 二轮修复（可观察化，QA 建议方案落地）

QA 插桩铁证（§11.3）：重扫同 runKey → job 已 completed → claimJob 跳过提交 + appendScanResults NOT EXISTS 丢行 → 重扫判定永远落不了库 → 覆盖门摘除与否测试不可区分。

修复（P1 场景，tests/t06c-runchain.test.ts）：

- 篡改 live 99.9 后**追加一条可见修订**（ingested 11:00 > 首修 09:00，payload close=10.6）→ 改变选中集 → 新快照头 → 新 runKey（五要素含 snapshotId）→ 新 job（queued）→ 重扫判定真落库；
- 三级断言：① 新快照头 ≥2 + 新 job 数 >1（可观察化前提，重扫判定确实落库）；② scan_results 行 close 必须读修订链冻结载荷（10.5/10.6 族），读被篡改 live 99.9 必红；③ signal_event candidate 事件 raw_event_json.close 同守护（事件通道）。

**摘门必红实测**：`if (snapshotId)` → `if (false && snapshotId)`（QA 同款注入）→ t06c **12/13（P1 红，红因=事件通道 raw close=99.9）**；恢复后 13/13 绿。首轮「0 红」的不可区分缺陷关闭。

## 三、§11.4 观察项：decisionAt 推进的重扫复用用例

新增 `QA-B1R2 SCAN`（真实 runScan e2e，非直调 freezeSnapshotForScan）：两轮扫描（runScan 内部 decisionAt=now 必然推进，store 层幂等查头按 decision_at miss）断言 heads 恒 1、两轮 job 引用同一快照——scan 层比对承重墙被 e2e 级用例锁定（QA 实证该形态下破坏比对即重复建头 1→2）。

## 四、破坏矩阵（靶点=共用谓词，协调者指定）

| # | 注入点（共用谓词内） | 实红 | 恢复 |
|---|---|---|---|
| ① 摘 publishedAt 分支 | R2 红（published 晚到入清单） | 绿 |
| ② 摘 conflict 整组排除 | R4 红 + t06a GAP-1 红 | 绿 |
| ③ 摘 eventAt≤asOf 分支 | R3 红（未来行入清单） | 绿 |
| ④ 摘 rebuilt 回补分支 | R1 红 + P5 红 + t06a REB-1 红 | 绿 |
| ⑤ scan.ts 覆盖门摘除（QA 同款） | t06c P1 红（99.9） | 绿 |

单点破坏（谓词内一处）同时打红 store 幂等（R 族）与语义（t06a）两侧；N1 靶点（⑤）摘门即红。详录见 [s1-t06-b1r2-breakmatrix.md](scratch/s1-t06-b1r2-breakmatrix.md)。

## 五、验收对照（QA 报告 §11.2/§11.3 + 任务书）

| 二轮验收标准 | 结果 |
|---|---|
| R1 rebuilt 回补同输入复跑同 id、heads 恒 1 | ✅（红→绿，scratch/evidence/b1r2-red.log → b1r2-green-core.log） |
| R2 published 晚到 同上 | ✅ 同上 |
| R3 未来事件日 同上 | ✅ 同上 |
| R4 open conflict 同上 | ✅ 同上 |
| P5 API rebuilt POST×2 → 200 同 id、计数不增 | ✅ 同上 |
| 首冻语义不变（rebuilt 单列/RECONSTRUCTION_ONLY/NO_REVISION/CONFLICT gap） | ✅（各用例 pre 断言保持，t06a 14/14 绿） |
| 四族破坏随修随红 | ✅（矩阵①-④） |
| N1 摘门必红 | ✅（矩阵⑤：P1 红，红因=99.9） |
| §11.4 decisionAt 推进重扫复用用例 | ✅（SCAN 用例，真实 runScan） |
| 全量回归 | 502 = 497 pass + 0 fail + 5 skip（基线 496 + 6 新用例，只增不减） |
| typecheck / pytest / Playwright | 0 错 / 56 passed / ALL CHECKS PASSED ✓ |
| 生产库零写入 | SHA 3c943d05… 一致、mtime Dec 17 16:44、行数不变（scratch/evidence/b1r2-prod-after.txt） |

## 六、证据清单（scratch/evidence/）

- 红：b1r2-red.log（5 红 1 绿：R1-R4/P5 红、SCAN 现状绿）
- 绿：b1r2-green-core.log（26/26）、b1r2-t06c.log、b1r2-t06c-n1.log（N1 强化 13/13）
- 破坏：b1r2-break1-red.log / b1r2-break2-red.log / b1r2-break2-t06a.log / b1r2-break3-red.log / b1r2-break4-red.log / b1r2-breakb-red.log（各摘各红）/ b1r2-break1-scan.log
- 恢复后：b1r2-all-restored.log（39/39）、b1r2-full-tests.log（502=497+0+5）、b1r2-pytest.txt（56）、b1r2-playwright.log（ALL PASS）、b1r2-prod-after.txt（零写入）

## 七、变更清单

- `src/server/snapshot/store.ts`：+pointTimeSelection（共用谓词）、主流程改消费谓词、selectedRevisionIds 管道化。
- `tests/t06-qa-b1r2-idempotency.test.ts`：新增 6 用例。
- `tests/t06c-runchain.test.ts`：P1 可观察化（新修订造新 runKey + 三级断言）。
- `src/server/scan.ts`：零改动。
