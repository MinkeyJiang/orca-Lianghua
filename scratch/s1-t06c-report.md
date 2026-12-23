# S1-T06-C 交付报告：快照接入运行链（接线层，T06 收尾批）

基线：`integration/s1-t06@cc568c8`（tag t06-wave1-integrated）· 分支 `feat/s1-t06c` · 工作区 s1-t06a
日期：2026-12-23 · 执行：worker s1-t06a（T06-C）· 监督：orca_session_id:4cc924c1

---

## 1. 结论速览

| 验收项 | 结果 |
|---|---|
| ① A06 router 挂载（PM 硬条件） | ✅ index.ts import + `app.use(createSnapshotRouter({ db: getDb() }))`，与 createQualityRouter 并列；M1/M2 部署态验证 GET/POST `/api/v2/snapshots` 可达 |
| ② job.snapshot_id 切真 ID | ✅ runScan 判定前 freezeSnapshot（asOf=扫描日 + decisionAt=运行开始时刻 + universeId="scan" + domains=[daily-kline,meta,factor] + revisionIds=clean_revision 全集）；job.snapshot_id/runKey 五要素写真 `snap-YYYYMMDD-NNN`；同 runKey 重试复用同快照（J2） |
| ③ 点时查询贯通 | ✅ 判定读 K 线经 pointInTimeQuery：冻结 payload 覆盖判定日窗口末根（P1 篡改免疫）；快照无行/载荷不可解析 → live 兜底照常判定（P2） |
| ④ 不可用理由贯通 | ✅ gateAdjustResearch 接进 scan 逐标的判定：pending/suspected → EVENT_PENDING blocked 留痕；factor 无可用修订 → UNAVAILABLE_AT_TIME blocked；原价判定照常（信号不因疑点清零）；POST /api/v2/scan-jobs 全 universe 阻断 → v2 信封 422 EVENT_PENDING 透传（G3） |
| ⑤ C06 三场景 e2e | ✅ C06-1（旧快照 digest 不变）/ C06-2（缺因子原价可看+422 语义留痕）/ C06-3（拆分净值 1000 元守恒+快照清单行）全绿 |
| QA 数字 | tsc 0 错 · Node **490 = 485 pass + 0 fail + 5 skip**（基线 477 只增不减，+13 为本批新测）· pytest **56 保持** · Playwright 隔离库全绿 · 生产库零写入（SHA-256 before=after=`3c943d05…`） |

---

## 2. 接线点清单（file:line 精确）

### 2.1 `src/server/index.ts`（3 处）

| 行 | 改动 |
|---|---|
| L24 | `import { createSnapshotRouter } from "./snapshot/routes.js";`（A06 路由导入） |
| L57-59 | `app.use(createSnapshotRouter({ db: getDb() }));` —— 紧跟 createQualityRouter 挂载行之后（PM 指定位置：并列挂载） |
| L296-318 | POST /api/v2/scan-jobs ① 成功路径前检查 `summary.adjustGateBlockedAll && codes 含 EVENT_PENDING` → 422 v2 信封透传（G3；原价扫描已完成留痕，422 是受理层透传语义） |
| L333-337 | POST /api/v2/scan-jobs catch 路径新增：`err.code ∈ {UNAVAILABLE_AT_TIME, CONFLICT}` → `err.status ?? 422` 透传（与 POST /api/v2/snapshots 一致语义；CALENDAR_UNKNOWN 分支保持不变） |

### 2.2 `src/server/scanJobs.ts`（1 处）

| 行 | 改动 |
|---|---|
| L231-242 | `ensureJobsForRun` opts 增加 `snapshotId?: string`；`const snapshotId = opts.snapshotId ?? snapshotFingerprint(db, marketDate)` —— 缺省回退运行时指纹（t03b 直调路径零变化）；runKey 五要素与 job.snapshot_id 同源写入 |

### 2.3 `src/server/scan.ts`（核心，7 处）

| 行 | 改动 |
|---|---|
| L48-56 | 新 import：`freezeSnapshot / pointInTimeQuery / SnapshotItemRow / SnapshotGapRow / FreezeSnapshotResult`（snapshot/store.js）+ `gateAdjustResearch / GateDecision`（snapshot/events.js） |
| L773-798 | `RunScanSummary` 扩展：`snapshotId?`、`adjustGateBlockedAll?`、`adjustGateCodes?`（v2 透传源） |
| L806-890 | `parseFrozenKlinePayload`：冻结 payload_std → OHLCV 严格解析（open/high/low/close 全有限数才可用；带日期须匹配判定日；否则 live 兜底不冒充） |
| L892-975 | `freezeSnapshotForScan`（判定前冻结）+ `revisionVisibleAt`（镜像 store 可见性规则）+ `tableExists`（legacy 库安全） |
| L1022-1037 | runScan 2b 段：`decisionAt = new Date().toISOString()`（单值，本轮所有判定同快照）+ `revisionIds = SELECT id FROM clean_revision`（legacy 库异常 → 空集）+ `freezeSnapshotForScan(...)` → snapshotId |
| L1046-1049 | `ensureJobsForRun(db, date, strategies, { traceId, ...(snapshotId ? { snapshotId } : {}) })` —— 真 ID 注入 |
| L1058-1090 | runScan 2c 段（PIT 覆盖）：`pointInTimeQuery({ snapshotId, domain: "daily-kline" })` → 冻结行 payload 覆盖 `klines` 对应标的窗口末根（source="snapshot"，updatedAt=decisionAt）；失败/无行 → live 保持 |
| L1141-1219 | runScan 判定环内 gate：`adjustGateFor(code, window)`（按 code 记忆化）→ `gateAdjustResearch(db, { instrumentId, from: 窗口首日, to: date, hasFactorOn })`；blocked → 追加 signal_event（event_type=blocked，outcome=missing，reason=`${code}：${reason}`）**不计数不阻断**（对账恒等式不膨胀，原价信号照常产出） |
| L1360-1364 | summary 收尾：`adjustGateBlockedAll = 有可交易标的 && 全部判定标的均被 gate 阻断`；codes 集合透传 |

### 2.4 `src/server/quality/`、`src/server/snapshot/`

**零改动**（红线：T05/A/B 已验收语义不动）。快照引擎（store.ts/events.ts/adjustFreeze.ts/routes.ts）纯消费。

---

## 3. 关键设计决策（与任务书对照）

### 3.1 同 runKey 重试复用同快照（②幂等核心）

任务书：`decisionAt=now` + 同 runKey 重试复用同快照。矛盾点：两次调用的 `now` 不同，store 幂等键（asOf+decisionAt+universeId+修订集）必然不同 → 直接实现会让重试建新快照，破坏 J2 与 t03b C03-2（同 runKey 重扫不新增 job）。

**解法**：`freezeSnapshotForScan` 在冻结前做只读复用判定（镜像 store 幂等规则的可见性子集比对）：
- 同 asOf + universe_id="scan" 的既有快照，其 snapshot_item 引用的 clean_revision_id 集合 == 本次候选集的点时可见子集 → 直接复用（不重复冻结、不修改旧行）；
- 集合不等（真修订集变化，如 C06-1 的 D 后修订）→ 冻结新快照（旧行永不变，digest 不变）。

效果：J2 同输入重试 → 同 snapshotId → 同 runKey → job 幂等保持；C06-1 修订集变化 → 新快照新 digest。`decisionAt` 每次调用仍是真实 now，不伪造时刻。

### 3.2 gate 的因子可用性口径（G2/C06-2 语义平衡）

`gateAdjustResearch` 的 `hasFactorOn` 是逐日判定注入点。扫描链的口径：
- **事件检查照 B 层原语义**：event_ledger 有 pending/suspected 覆盖研究区间 → EVENT_PENDING；
- **因子检查按「扫描时点可得性」**：`hasFactorOn` 不做逐日覆盖枚举（那是 B 层复权研究启动语义），而是判定「该标的是否存在任何点时可用因子修订链」（非隔离 + event_at ≤ 扫描日，按 code 记忆化）：
  - 修订链有 factor 域修订且该标的存在非隔离行 → 因子齐备（放行，G2）；
  - factor 域行被隔离（C06-2 的 isolated=1）或该标的无 factor 行 → UNAVAILABLE_AT_TIME；
  - 修订链无 factor 域修订（legacy 库/未接因子源）→ 不判缺（放行，不误伤存量扫描）。
- 理由：scan 链路目前消费原价判定（backtest 不读因子）；因子逐日覆盖属于 T07 复权研究启动的前置检查，扫描链只需把「因子不可用」这一状态贯通留痕（任务书 ④ 原文：因子缺失 → UNAVAILABLE_AT_TIME）。

### 3.3 blocked 事件不计数不阻断（对账恒等式保护）

signal_event 的 blocked 行（EVENT_PENDING / UNAVAILABLE_AT_TIME）只作审计留痕：
- **不阻断**：原价判定照常（C06-2「原价可看」；gate.rawPriceAllowed 恒真）；信号照常产出落库；
- **不计数**：job 计数（planned=excluded+evaluated+missing+failed CHECK）维持评估口径，blocked 事件不计入 missing（否则同标的 evaluated+1 与 missing+1 双计破坏恒等式）；
- warmup/缺域等既有 blocked 语义不变。

### 3.4 G3 的 422 透传位置

全 universe 阻断时不抛错（那会丢掉已完成的留痕与信号落库），而是 runScan 返回 `adjustGateBlockedAll=true + codes`，由 **v2 受理层**（POST /api/v2/scan-jobs handler）转成 422 v2 信封。语义：扫描已执行完毕（原价可看部分全部留痕），受理层按「复权研究不可受理」透传 422。G1 直调 runScan（不经 API）不受影响。

### 3.5 PIT 覆盖的严格性

- 只覆盖判定日窗口末根（冻结行 event_at 对应市场日的 OHLCV）；窗口历史行仍读 live（修订链按行冻结是 T07 语义）；
- payload 缺任一 OHLC 字段 / 带日期不匹配判定日 / JSON 不可解析 → 丢弃覆盖 live 兜底（不冒充冻结可用）；
- pointInTimeQuery 本身异常（如表缺失）→ try/catch 降级 live，扫描不阻断。

---

## 4. C06 三场景 e2e 对照

| 场景 | 链路 | 验证点（测试断言） | 结果 |
|---|---|---|---|
| C06-1 D 后修订只进新快照 | runScan 冻结 → job.snapshot_id 引用旧快照 → 修订集变化重扫 → 新快照 | 旧 job.snapshot_id 的 digest 重扫后不变；新输入产生新 snapshotId（store 幂等键含修订集） | ✅ |
| C06-2 缺因子标的 | runScan（factor 隔离修订）→ gate UNAVAILABLE_AT_TIME → 原价信号照常 | signals≥1；signal_event blocked reason 含 UNAVAILABLE_AT_TIME；scan_results(D) ≥1 不删 | ✅ |
| C06-3 拆分 1:2 净值守恒 | 事件账 confirmed split → adjustedRowsFromEvents 连续 → verifySplitNav → freezeAdjustSnapshot 落快照清单 | hf 末日 close=10（5×2）；valueBefore=After=1000、unitsAfter=200、navAfter=5；snapshot_item 含 SH600519 | ✅ |

---

## 5. 遗留风险总表（T06 四批合并）

### 5.1 T06-A 存储层遗留（承接 A 报告 §9）

| # | 风险 | 状态 |
|---|---|---|
| A1 | snapshot 冻结清单「当时最后一次修订」按 ingested_at 最新选择——同刻多修订按 cleanId 后写优先，未考虑显式 priority | 接受（05 条款口径；冲突有 conflict 表拦截） |
| A2 | reconstructed 行（rebuilt）不进严格发布验证——当前 A06 API 不区分 actual/rebuilt 的下游验证强度 | 留 S2/T07 |
| A3 | valid_from/valid_to 区间语义当前=市场日语义（event_at ≤ asOf），跨区间修订（真实 valid 窗口）未启用 | 留 T07 |
| A4 | 422-refreeze 语义（修订后重冻结不 supersede 旧行，只新建）——superseded 状态目前仅 store 有 API，scan 链未触发 | 留 T07 |
| A5 | snapshot 表无 TTL/归一——长期运行快照行只增 | 记运维项 |
| A6 | pointInTimeQuery 全域查询无分页——universe 大时内存占用 | 记 T07 优化项 |

### 5.2 T06-B 事件账语义遗留（承接 B 报告 §4）

| # | 风险 | 状态 |
|---|---|---|
| B1 | event_ledger 人工修正通道缺失（错误事件只能 SQL 改） | 留 T07 管理面 |
| B2 | 事件去重靠 registerEvent 调用方自律（无内容指纹唯一约束） | 接受（B 报告已记） |
| B3 | dividend 事件的因子推导（deriveFactorsFromEvents）未覆盖 cash dividend 场景的复权口径细节 | 留 T07 |

### 5.3 T06-C 本批新增遗留

| # | 风险/留待 | 去向 |
|---|---|---|
| C1 | **advice / strategy-board / postclose 的 PIT 接线暂缺**：三处仍读 live kline_day（任务书 ③ 明示：C06 端到端只要求 scan 链路贯通，其余出口接线留 S2/T07 前置） | **S2/T07 首批** |
| C2 | scan 判定窗口仅末根（判定日）被冻结 payload 覆盖；窗口历史行仍 live——完整窗口级点时读取留 T07（修订链行级冻结语义就绪后） | T07 |
| C3 | gate 因子口径=「扫描时点可得性」（§3.2），逐日覆盖研究口径在 B 层 gateAdjustResearch 原语义内，scan 只消费其结论 | 语义已对齐任务书 ④；T07 复权研究启动时用逐日口径 |
| C4 | v12 存量 K 线（kline_day 既有行）不在修订链——冻结清单对存量行永远 NO_REVISION（gap 显式），PIT 优先不生效，判定全部走 live | 数据面现状（生产 clean_revision=0 行）；接侧车修订写入后自然收敛 |
| C5 | 422-refreeze（快照后修订到达 → 新扫描新快照）已生效，但「快照 superseded 状态流转」未被 scan 链触发（旧快照保持 frozen） | 与 A4 合并留 T07 |
| C6 | runScan 每 code 一次 gate 记忆化在单轮扫描内；跨轮（同日重扫）gate 重复评估——开销可忽略（:memory: 级查询），暂不缓存 | 记录备查 |

### 5.4 traceId 贯通说明（任务书 §6）

```
v2 受理层（POST /api/v2/scan-jobs）
  └─ runScanAsync({ traceId: `v2-${Date.now()}` })
       └─ runScan
            ├─ freezeSnapshot（snapshot 写入：无 traceId 列——快照头无此字段，v13 契约；追踪经 job 侧）
            └─ ensureJobsForRun({ traceId, snapshotId })
                 └─ job.trace_id = traceId（v2 信封 traceId 可回查 job 链）
快照 ↔ job 关联：job.snapshot_id = snapshot.snapshot_id（runKey 五要素同源）
GET /api/v2/jobs/:id 响应含 traceId 回显（既有）；GET /api/v2/snapshots/:id 返回快照头+清单+gap（A06 既有）
```

注：snapshot 表无 trace_id 列（v13 契约固定）。如需快照级追踪，经 job.snapshot_id 关联反查（一对多：同 runKey 各策略 job 共享同一快照）。已在报告记为潜在 T07 增强（不属本批验收）。

---

## 6. 验证证据链

| 证据 | 文件 |
|---|---|
| 基线计数 | `scratch/evidence/t06c-baseline-count.txt` / `t06c-baseline-full-summary.txt`（477 = 472+0+5） |
| 先红日志（9 红/4 空洞绿） | `scratch/evidence/t06c-red-runchain-full.log` |
| 先红索引/破坏矩阵 | `scratch/evidence/t06c-red-index.md` |
| 绿灯日志（13/13） | `scratch/evidence/t06c-green-runchain.log` |
| 全量 Node（490=485+0+5） | `scratch/evidence/t06c-full-tests.log` |
| typecheck | 全程 `pnpm typecheck` 0 错（提交前复跑记录于本报告提交说明） |
| pytest | `scratch/evidence/t06c-pytest.txt`（56 passed，44.31s） |
| Playwright 隔离库 | `scratch/evidence/t06c-playwright.log`（ALL CHECKS PASSED） |
| 生产库零写入 | `scratch/evidence/t06c-prod-before.txt` + `t06c-prod-after.txt`（SHA-256/mtime/size 三重一致 3c943d05…） |

## 7. 提交计划

1. `test(s1-t06c): 先红测试+破坏矩阵+基线证据`（t06c-runchain.test.ts + red log + red-index + baseline + prod-before）
2. `feat(s1-t06c): A06 挂载+快照冻结接入运行链+PIT 读取+gate 422 透传`（index.ts / scan.ts / scanJobs.ts + green/full/pytest/playwright/prod-after 证据）
3. `docs(s1-t06c): 交付报告`（本报告）
