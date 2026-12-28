# W3 主跑（F2 修复后）84 跑证据：双档 provenance

任务：T08 后置 F2（execution-v1 停牌/缺行日净值标记修复）修复后 84 跑证据留档。
本文件只做留档说明，不改任何数值、不改任何代码。

## 0. 一句话结论

两套证据在「generatedAt / cloneDbSha256 / runId」三类允许字段之外**完全等价**：
28/28 组、84/84 跑的 digest、finalEquity、executedFills、buyDates、rejects、rowsDigest 逐位相等；
第二批 runId = 第一批 runId + 84（按原顺序一一对应，且两批各自连续）。
当前工作区同名 3 文件曾被覆盖，原因是**主管独立复跑**写了同名文件，**不是数值漂移**。

## 1. 两套坐标

| 项 | 套 A：worker（修复后主跑） | 套 B：supervisor（主管独立复跑） |
| --- | --- | --- |
| 生成者 | worker（structworker，F2 修复实现方） | 平台开发主管 |
| generatedAt | 2026-12-25T08:54:27.047Z | 2026-12-25T09:03:40.018Z |
| runIds | 337 .. 420（84 跑） | 421 .. 504（84 跑） |
| 开工副本 cloneDbSha256 | 1409de147633a2ffa874e4a7dab0ff40db39cd728e4e6a190aa5a108df45e0ad | 06667ed8c0acf3a9257a50b826ebc88c5ba56353f6cd996288961857e61a3b23 |
| 收工副本 cloneDbSha256 | 06667ed8c0acf3a9257a50b826ebc88c5ba56353f6cd996288961857e61a3b23 | fe0ed6fe7b94cf3c6edfa177f06597554b94f84d0dec3d1fa86e597d99e437fd |
| 文件位置 | `scratch/evidence/w3-mainrun5-84-runs.json` / `.log` / `w3-mainrun5-28-groups.txt` | `scratch/evidence/w3-mainrun5-supervisor-84-runs.json` / `.log` / `w3-mainrun5-supervisor-28-groups.txt` |

两套共用的不变量（两版逐字相同，未被允许字段影响）：
- universeSha256 = 47a28d591f82eda1…（universe@71a5f6f，14 codes，buckets 11 / excluded 4）
- protocolId = w3-research-protocol-v1.0；windowEnd = 2026-12-17；bars = 1600
- 权威日历：data.tradeDates()（侧车 /trade-dates，一次取得后冻结），1601 trading days，2020-05-15..2026-12-17
- summary：totalGroups 28 / consistentGroups 28 / totalRuns 84 / allConsistent true

## 2. runId 映射

- 按 (group 顺序, 组内 run 顺序) 一一对应：newRunId = oldRunId + 84。
- 旧批 337..420 连续无洞；新批 421..504 连续无洞；映射无交叉、无重复。
- 组顺序两版完全一致（28 组 code×strategy 逐一相同）。
- `w3-mainrun5-28-groups.txt`：把套 A 文本里的 runId 全部 +84 后，与套 B 文本**逐字相等**（该文件无时间戳与 clone sha，+84 即完全等价）。
- `w3-mainrun5-84-runs.log`：把套 A 的 runId 全部 +84 **并且**把 `start/end` 时间戳与 `clone db … sha256=` 归位后，与套 B **逐字相等**；除这三处外无任何差异。

## 3. 等价性核验（主管独立执行）

规范化 JSON（剔除 generatedAt / cloneDbSha256 / runId 后 sort_keys 序列化）：
- 套 A 与套 B 规范化后 SHA-256 相等 = `70b56d0124c56df0f8037b71121ee8047d0e89086173249e78beb4e637ce3fc3`（双方同值）
- 逐跑字段比对：digest / finalEquity / buyDates / executedFills / rejects 等除 runId 外全部相等，mismatch = 0
- 组级 consistent 标志：28/28 为 true，0 problem

PM 侧的规范化串（c5ac351afb892b69f2537481cfbdc72d18cc95ce8145b66b39d2aa6110423d6f 与 fffd302706edab604083e79f5e66666bb99ccccc2ac6fa018f94c68b3ed18f8a）由 PM 用其自己的规范化配方得到；主管这边用「文本 runId 全 +84 后逐字相等」与「JSON 字段级 0 mismatch」两条独立路径复现了同一结论。不同配方得到不同规范化串属正常，不构成矛盾。

log 文件差异（规范化后）仅剩 `[mainrun] start …Z` / `[mainrun] end …Z` 两行时间戳、`clone db … sha256=` 一行，其余逐字相同。

## 4. 文件 SHA-256

套 A（worker，HEAD 保留内容）：
- `w3-mainrun5-84-runs.json`：5c7abffab49019af5628ad373545b9df6a252fa660161d656e5b649ebdd02b2a
- `w3-mainrun5-84-runs.log`：23a29624a837c014468179ca2ddd8aa5dd60ca67d7c5a0a2fe07dd81c956f07f
- `w3-mainrun5-28-groups.txt`：40b9a8f8dc5ae8f36d74bc9a6986648ba19c474faa5fc5fc6a19a7634f12ff53

套 B（supervisor）：
- `w3-mainrun5-supervisor-84-runs.json`：75fb8ed1cc4b28dd9d4c2a0d7e490b37c78cfb3e20236585a3354e44a40504b7
- `w3-mainrun5-supervisor-84-runs.log`：389d14bababc15f54d6a92daf3194a33929fd6d5e5c436f958074da46b206d75
- `w3-mainrun5-supervisor-28-groups.txt`：be4625b07ade48bf22d4c8ee287adb4f81a0c77b2bd32d31bfe70d1c232b5026

## 5. 覆盖事件说明

1. 套 A 由 worker 产出并随提交 1a1c361 入库（runIds 337..420）。
2. 主管独立复跑 v7c 在**同一工作区**以同名文件写出结果（runIds 421..504），导致工作区同名 3 文件内容被替换为套 B，出现 dirty。
3. 本次留档处理：把同名 3 文件 `git checkout` 回 HEAD@1a1c361 的套 A 内容（保留文件名与历史、不重写 337..420 provenance）；套 B 内容另存为 `*-supervisor-*` 三个显式文件名。
4. 因此「同名文件曾与 HEAD 不同」是复跑写入同名文件所致，**不是同一输入下数值漂移**；同一输入下两套 digest/finalEquity 等逐位相等已在第 3 节证明。

## 6. 边界声明

- 本次提交为纯证据提交：只增/改 `scratch/evidence/` 下证据文件与本说明，不动 engine.ts、w3-mainrun.ts、tests、universe、协议阈值、fixture、migration 或任何功能代码。
- 未重跑数值、未 push / merge / deploy / PR、未写生产库（无 checkpoint / restore / reset / DDL），未调用 /api/klines/:code。
