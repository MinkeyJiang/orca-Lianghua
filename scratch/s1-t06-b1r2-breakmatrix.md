# S1-T06 QA-B1 二轮修复 · 破坏验证矩阵（靶点=共用谓词 pointTimeSelection）

- 任务：task_f4ef8431c211（dispatch ctx_5ebc1d2d9a81）
- 分支：`fix/s1-t06-b1r2-idempotency`（基 integration/s1-t06@152f6da，tag t06-b1-fixed）
- 日期：2026-12-23
- 靶点调整（协调者 msg_9d8feb3a16e9 补充）：二轮抽共用谓词消双处漂移后，破坏注入打在**共用谓词本身**——单点破坏须同时打红 store 与 scan 两处判红（只破坏调用点防不住谓词自身漂移）；P1 新场景以摘除共用谓词的覆盖分支为准。

---

## 破坏矩阵（四注入点，全部打在共用谓词 `pointTimeSelection` 本身，store.ts）

| # | 注入点（共用谓词内） | 手法 | 实红（破坏下） | 恢复 |
|---|---|---|---|---|
| ① | 谓词②点时可见分支：摘 `publishedAt ≤ decisionAt` 检查 | python 精确替换 count==1 | b1r2 用例 **R2 红**（published 晚到族：published>decisionAt 行被误当可见入清单，幂等/语义双红）；scan 侧该族无 runScan e2e（P1 场景无 published 晚到输入，红点在 store/API 层 R2/P5 族） | 绿 |
| ② | 谓词①open conflict 分支：整组排除摘除（`openConflict=null`） | python 精确替换 count==1 | b1r2 用例 **R4 红**（open conflict 行入清单，首冻 CONFLICT 语义红）+ **t06a GAP-1 红**（冲突修订对清单零行断言红）——store+API 两侧判红 | 绿 |
| ③ | 谓词③有效区间分支：摘 `day ≤ asOf`（未来事件日放行） | python 精确替换 count==1 | b1r2 用例 **R3 红**（未来事件日行入清单，首冻 NO_REVISION 语义红） | 绿 |
| ④ | 谓词⑤rebuilt 回补分支：摘回补清单行（`if (false && backfill…)`） | python 精确替换 count==1 | b1r2 用例 **R1 红**（rebuilt 行不入清单 → 同输入比对恒不等重复建头）+ **P5 红**（API rebuilt 变体）+ **t06a REB-1 红**（rebuilt 语义红）——三处判红 | 绿 |
| ⑤（N1） | scan.ts 点时覆盖门：`if (snapshotId)` → `if (false && …)`（QA 二轮同款注入点，摘门） | python 精确替换 count==1 | **t06c P1 红**（13 中 1 红：新 job 的事件通道 raw_event_json.close=99.9——被篡改 live 读入判定）——首轮 0 红的观测盲区已消除 | 绿 |

### 靶点说明

- 二轮修复把主流程选择语义抽为共用谓词 `pointTimeSelection`（store.ts 导出），freezeSnapshot 主流程与幂等比对（selectedRevisionIds）**同调消费**；scan.ts 复用判定经 selectedRevisionIds 亦间接消费同一谓词——单点破坏谓词即同时污染三处消费方（store 主流程/store 幂等/scan 复用）。
- 注入 ①③ 为「谓词分支摘除」：store 侧 R2/R3 用例红（首冻语义断言+幂等断言双红）；scan 侧 P1 场景输入不含 published 晚到/未来事件日修订，故该两族 scan 侧无独立红（与 QA 二轮 11.4 同理：run 链 e2e 只承重「选中集比对」本身，见 SCAN 用例与破坏 ⑥）。
- 破坏 ⑤ 摘 scan.ts 覆盖门（`if (snapshotId)`）为 QA 二轮同款靶点保留——P1 可观察化后从 0 红变 1 红（摘门必红达成）。

## N1 随修随红（破坏 ⑤ 详录）

- 修复：P1 场景篡改后追加一条可见修订（ingested 更晚、改选中集）→ 新快照头 → 新 runKey → 新 job（queued）→ 重扫判定真落库（QA 建议方案一）。
- 断言三级：① 新快照头+新 job 数量断言（可观察化前提）；② scan_results 行 close 必须读修订链冻结载荷（10.5/10.6 族，读 99.9 必红）；③ signal_event candidate 事件 raw_event_json.close 同守护（事件通道）。
- 摘门实测：t06c 12/13（P1 红，红因=事件通道 close=99.9）；恢复后 13/13 绿。**随修随红达成**。

## 全量证据

| 项 | 结果 | 证据 |
|---|---|---|
| 红测试（修复前） | R1/R2/R3/R4/P5 5 红 + SCAN 1 绿（承重墙现状绿） | scratch/evidence/b1r2-red.log |
| 修复后核心 | 26/26 绿（b1r2 6 + b1 6 + t06a 14） | scratch/evidence/b1r2-green-core.log |
| t06c（含 N1 强化 P1） | 13/13 绿 | scratch/evidence/b1r2-t06c-n1.log |
| 破坏 ①-④（谓词分支） | 各自随修随红、恢复后绿 | b1r2-break1-red.log / b1r2-break2-red.log + b1r2-break2-t06a.log / b1r2-break3-red.log / b1r2-break4-red.log |
| 破坏 ⑤（N1 摘门） | t06c 1 红（P1） | scratch/evidence/b1r2-breakb-red.log |
| 恢复后四文件回归 | 39/39 绿 | scratch/evidence/b1r2-all-restored.log |
| 全量 Node | **502 = 497 pass + 0 fail + 5 skip**（基线 496，+6 新用例，只增不减） | scratch/evidence/b1r2-full-tests.log |
| typecheck | 0 错 | pnpm typecheck exit 0 |
| pytest | 56 passed | scratch/evidence/b1r2-pytest.txt |
| Playwright | ALL CHECKS PASSED ✓ | scratch/evidence/b1r2-playwright.log |
| 生产库零写入 | SHA 3c943d05… 一致、mtime Dec 17 16:44、行数不变 | scratch/evidence/b1r2-prod-after.txt |

## 修复文件

- `src/server/snapshot/store.ts`：新增导出 `pointTimeSelection`（主流程选择语义共用谓词：三约束+rebuilt+gap 语义完整复刻）；主流程 freezeSnapshot 分组选择改消费谓词；`selectedRevisionIds` 改为谓词的清单集投影（一行管道）。
- `src/server/scan.ts`：零改动（首轮已 import selectedRevisionIds，本轮谓词语义升级自动生效）。
- `tests/t06-qa-b1r2-idempotency.test.ts`：新增（6 用例：R1/R2/R3/R4/P5/SCAN）。
- `tests/t06c-runchain.test.ts`：P1 可观察化改造（新修订→新 runKey→新 job→判定落库 + 三级断言）。
