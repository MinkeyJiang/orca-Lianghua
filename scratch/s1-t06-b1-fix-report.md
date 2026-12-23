# S1/T06 — QA 终验退回修复记录（B1 阻塞 + N1 提示）

- 任务：task_83b8f771c28b（dispatch ctx_0ca2106b17f3）
- 分支：`fix/s1-t06-b1-idempotency`（基 `integration/s1-t06@2d181b9`，tag t06-complete）
- 日期：2026-12-23
- 说明：QA 报告文件（scratch/s1-t06-qa-report.md）不在本地工作区，本报告按任务书所列 QA 退回条目（B1 阻塞 / N1 提示）组织修复记录。

---

## B1（阻塞）：快照「同输入幂等」在同标的 ≥2 可见修订时失效

### 现象（QA 实测）

同标的存在 ≥2 个可见修订时，对 `POST /api/v2/snapshots` 以完全相同 body 二次请求，返回 `201`（新建）而非 `200`（幂等复用），快照数递增（3 → 4）。契约 07「同输入幂等」被破坏。

### 根因

`src/server/snapshot/store.ts` 幂等比对两侧口径不一致：

- 左侧 `itemIds`：既有快照清单引用的「选中修订集」——主流程按选择规则（同标的取 ingested 最新 / 同刻 cleanId 最大）每标的只留 1 行；
- 右侧 `visibleIds`：本次输入的「全部可见修订集」——每标的含全部可见版本行。

多版修订下两侧恒不等 → `setsEqual` 永不命中 → 永远新建。单修订（IDEM-1）与不同标的各 1 修订（IDEM-2）的既有用例构造不出多版同标的场景，故未拦截。

同型缺陷在 `src/server/scan.ts` 的快照复用判定（freezeSnapshotForScan）：候选为 clean_revision 全集，修订链正常演进时每次扫描都会新建快照头。

### 修复

1. **新增共用函数** `selectedRevisionIds(db, revisionIds, domains, decisionAt, asOf)`（store.ts 导出，scan.ts 复用）：把输入候选集按「主选择规则」折算为选中集——
   - 逐 domain×instrument 分组；
   - 只保留请求域；
   - `ingestedAt ≤ decisionAt` 可见性过滤；
   - 同标的取 ingestedAt 最新，同刻取 cleanId 最大（与 pointInTimeQuery 选择语义一致）；
   - 隔离选中的标的跳过（不出行，与主流程 gap 语义一致）；
   - 排序返回，保证比对稳定。
2. **store.ts 幂等块改写**：`existing` 头存在时先算 `selectedIds`，逐头比较 `setsEqual(itemIds, selectedIds)`，命中返回已有快照（200）。
3. **scan.ts 复用判定同语义改写**：`itemIds` 与 `selectedIds` 逐位相等（等长 + 每位相同）才复用；删除旧 `revisionVisibleAt` 辅助。

### 口径说明（安全方向）

`selectedRevisionIds` 的可见性过滤只查 `ingestedAt ≤ decisionAt`，未过滤 `publishedAt`/`eventAt`。若输入候选含 `publishedAt > decisionAt` 的行，简化版会将其计入「最新」竞争，可能算出与主流程不同的选中集——后果是幂等漏判（多建一个快照），不会假命中（不会把不同输入误判为同输入）。宁可多建、不可错复用，方向安全；常规路径（现有全量 496 用例）无碍。

### 语义回归围栏（红→绿 + 既有用例保持绿）

- 新增 `tests/t06-qa-b1-idempotency.test.ts` 6 用例（先红后绿，红证据 `scratch/evidence/b1-red.log`，绿证据 `b1-both-fix.log`）：
  1. API：同 body 二次 POST → 200 同 id、快照数不增（修复前实得 201，红）；
  2. store 层幂等：两次 freezeSnapshot 同 snapshotId（修复前不同，红）；
  3. 隔离选中（gap）情形幂等复用（修复前 snap-001 vs 002 不命中，红）；
  4. scan 复用判定：同输入复用同快照（修复前未命中，红）;
  5. 新修订到达改变选中 → 产出新快照（C06-1 语义保持，修复前后均绿）；
  6. 候选扩展但选中未变 → 仍幂等复用。
- 既有回归保持绿：IDEM-1（单修订）、IDEM-2（不同标的）、C06-1（新修订只进新快照）、隔离 gap 语义（t06a 全绿）。

## N1（提示）：P1 断言空转 → 行为级守护强化

### 修复内容

`tests/t06c-runchain.test.ts` P1 用例：重扫断言从「信号计数不回退」类空转断言，改为行为级守护——重扫后 `SH600519 × ma_cross` 必须仍存在 buy 信号，且其 `close` 等于冻结价（10.5），逐行断言（`scratch/evidence/b1-t06c-green.log`）。

### 守护边界（如实记录）

多次 mutation 验证表明：关闭 PIT overlay 后该强化断言仍绿。原因链——重扫时 job 已 succeeded，claimJob 返回 null 跳过事件写入；评估环虽会以被篡改价格重跑，但 scan_results 写入被同键幂等去重（旧行保留），signal_event 同键幂等跳过，被篡改评估的产物在架构上不可观察（append-only + 幂等去重）。

因此 P1 强化守护的是「**旧行不被污染**」（重扫不篡改既有结果、冻结价不被覆盖）；真正的 re-eval 读路径由 t06a store 层 pointInTimeQuery 用例与 b1 复用判定用例锁定。此为当前架构下的可观察边界，非断言缺陷。

## 全量证据

| 项 | 结果 | 证据 |
|---|---|---|
| 相关测试（b1+t06a+t06c） | 33/33 绿 | scratch/evidence/b1-related-tests.log |
| 红测试（修复前） | 5 红 / 1 绿 | scratch/evidence/b1-red.log |
| 修复后 b1 用例 | 6/6 绿 | scratch/evidence/b1-both-fix.log |
| t06c（含强化 P1） | 13/13 绿 | scratch/evidence/b1-t06c-green.log |
| 全量 Node | 496 = 491 pass + 0 fail + 5 skip（基线 490，+6 只增不减） | scratch/evidence/b1-full-tests.log |
| typecheck | 0 错 | （pnpm typecheck，退出码 0） |
| pytest（侧车） | 56 passed（保持） | scratch/evidence/b1-pytest.txt |
| Playwright | ALL CHECKS PASSED ✓ | scratch/evidence/b1-playwright.log |
| 生产库零写入 | SHA 3c943d05… 与基线一致，mtime Dec 17 16:44 不变；positions=3 watchlist=3 kline_day=4128 scan_results=12 | scratch/evidence/b1-prod-after.txt |

## 变更清单

- `src/server/snapshot/store.ts`：新增 `selectedRevisionIds`；幂等块改写为选中集比对。
- `src/server/scan.ts`：复用判定同语义改写，复用 `selectedRevisionIds`，删 `revisionVisibleAt`。
- `tests/t06-qa-b1-idempotency.test.ts`：新增（6 用例，先红后绿）。
- `tests/t06c-runchain.test.ts`：P1 断言行为级强化。
