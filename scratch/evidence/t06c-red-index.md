# T06-C 先红索引（case → 注入点 → 断言）

先红证据：`t06c-red-runchain-full.log`（13 tests：9 red / 4 pass——4 个 pass 为未接线时经存储层直调或空集幂等的空洞通过，接线后语义生效，见下表备注）。
绿灯证据：`t06c-green-runchain-full.log`（13/13 pass）。
全量：`t06c-full-tests.log`（490 = 485 pass + 0 fail + 5 skip，基线 477 只增不减）。

## 破坏矩阵

| # | 用例 | 注入点（若不实现则出现的错误行为） | 断言 | 先红原因（未接线时） | 接线后 |
|---|------|----------------------------------|------|---------------------|--------|
| M1 | createApp 部署态 GET /api/v2/snapshots/:id | index.ts 不挂 createSnapshotRouter → Express 默认 404（无 v2 信封 code 字段） | 404 + `ok:false` + `code:"SNAPSHOT_NOT_FOUND"` | 红：默认 404 无 code | 绿 |
| M2 | createApp 部署态 POST /api/v2/snapshots | 同上（路由不存在 → 404 非 201） | 201 + `ok:true` + snapshotId 匹配 `snap-\d{8}-\d{3,}` | 红：404 | 绿 |
| J1 | runScan 判定前冻结快照 → job.snapshot_id 写真 ID | ensureJobsForRun 无 snapshotId 注入 → job.snapshot_id = 运行时指纹 `k…`，runKey 五要素≠快照 id | snapshot 表非空；`job.snapshot_id` 匹配 `snap-*` 且引用实存行；`as_of=扫描日`；`run_key.split("|")[4] == snapshot_id` | 红：指纹不匹配 snap- 格式 | 绿 |
| J2 | 同 runKey 重试复用同快照 | decisionAt=now 每次 → freezeSnapshot 建新快照 → snapshot 行膨胀 | 重扫后 snapshot 行数不变 + job 行数不变 | 空洞 pass（两次扫描都未冻结，0=0）；接线后语义生效：reuse-check 保证同修订集复用 | 绿 |
| J3 | 冻结三域齐全（无修订域显式 gap NO_REVISION） | freezeSnapshot 未接 / domains 缺失 → snapshot_item/gap 空 | snapshot_item 含 daily-kline 行；gap 含 meta+factor 的 NO_REVISION | 红：无快照表行 | 绿 |
| P1 | 快照冻结版本优先（冻结后改 K 线，重扫判定仍按冻结窗口） | 判定读 live kline_day → 被篡改的 99.9 进信号 | buy 信号 close=10.5（冻结版）≠ 99.9（被篡改 live） | 红：读 live 得 99.9 | 绿（PIT overlay 覆盖判定日窗口末根） |
| P2 | 快照无该标的该域行 → live 兜底（空清单以 gap 显式） | 快照缺席阻断扫描 / 冒充冻结可用 | signals≥1（live 兜底出信号）+ items+gaps≥1（不冒充） | 红：无快照 → gaps=0 断言失败 | 绿（修订链空 → 全域 NO_REVISION gap；live 照常判定） |
| G1 | pending 事件 → 该标的复权判定 blocked（EVENT_PENDING 留痕），原价判定照常 | gateAdjustResearch 未接 scan → 无 blocked 事件 | signal_event 有 blocked 且 reason 含 EVENT_PENDING；signals 不清零 | 红：无 blocked 事件 | 绿（逐标的 gate，blocked 留痕不阻断原价信号） |
| G2 | confirmed 事件 + 因子齐备 → 不误阻断 | gate 误把无事件/confirmed 当阻断 → EVENT_PENDING 误留痕 | EVENT_PENDING blocked=0 | 空洞 pass（无 gate 时自然无 EVENT_PENDING）；接线后语义生效：事件检查在、无疑点不阻断 | 绿 |
| G3 | POST /api/v2/scan-jobs 全 universe 疑点阻断 → v2 信封 422 EVENT_PENDING | v2 受理层不透传 → 200 或 502 | 422 + `ok:false` + `code:"EVENT_PENDING"` | 红：200 ≠ 422 | 绿（runScan summary.adjustGateBlockedAll → v2 路由 422 透传） |
| C06-1 | D 后修订只进新快照——旧 job 引用旧 digest 不变 | freezeSnapshot 原地改旧行 / 修订集变化仍复用旧快照 | 旧 job.snapshot_id 的 digest 在重扫后不变 | 空洞 pass（store 层直调验证不可变性）；接线后经真实 runScan 链路验证 | 绿 |
| C06-2 | 因子缺失标的 → 原价信号照常出 + 复权判定 UNAVAILABLE_AT_TIME blocked | 缺因子静默放行 / 或把原价判定也阻断 | blocked 含 UNAVAILABLE_AT_TIME；signals≥1；scan_results 不删 | 红：无 blocked 事件 | 绿（factor 隔离修订 → 无可用因子链 → gate 422 语义留痕；原价照常） |
| C06-3 | 拆分事件 → 事件账因子 + 快照清单行 → 拆分净值 1000 元 | 事件账/快照链路断 → 净值不守恒 | adjustedRowsFromEvents 连续（5×2=10）；verifySplitNav valueBefore=After=1000；snapshot_item 落 SH600519 | 空洞 pass（adjustFreeze/store 直调）；接线后经 scan 链路夹具事件与快照清单验证 | 绿 |

## 空洞通过（vacuous pass）说明

J2/G2/C06-1/C06-3 四例在未接线时通过（红日志标 ✔），原因：它们的断言在「扫描不冻结快照/gate 未接」时空洞成立（0=0 幂等、无 gate 自然无误阻断、存储层直调不依赖接线）。接线后这四例才真正行使语义：
- J2：同修订集重试必须复用同快照（不再 0=0，而是复用判定的真语义）；
- G2：gate 已接，confirmed+因子齐备必须放行（防误阻断回归）；
- C06-1/C06-3：经真实 scan 链路夹具验证（非纯存储层直调）。
