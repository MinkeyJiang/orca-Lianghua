# S1-T06A 报告：快照存储与点时查询（存储层）

- 分支：`MinkeyJiang/s1-t06a`（基线 main@4ab71af，未合并 main、未 push main）
- 日期：2026-12-23
- 状态：**完成**（存储层交付；业务接线与 index.ts 挂载不在本批）
- 侧车：零改动（`git diff sidewinder/` 为空；pytest 56 证明）
- 生产库：零写入（SHA-256 前后一致 3c943d05…ec64；全部演练在 os.tmpdir()）

---

## 1. v13 表结构说明（任务书 §1 逐表对照）

`src/server/migrations.ts` 追加 v13 段（`TARGET_SCHEMA_VERSION` 12→13），全部语句在
`runMigrations` 既有事务框架内：中途失败原子回滚、最后推进 `user_version`、重复执行幂等
（CREATE TABLE IF NOT EXISTS + 索引 IF NOT EXISTS）。无 legacy/种子（全新表，v12 数据零迁移）。

### 1.1 `snapshot`（快照头，★B/A06）

| 列 | 类型/约束 | 语义 |
|---|---|---|
| id | INTEGER PK AUTOINCREMENT | |
| snapshot_id | TEXT NOT NULL UNIQUE | ★幂等/引用键，如 `snap-20261222-001` |
| as_of | TEXT NOT NULL | 市场日（YYYY-MM-DD） |
| decision_at | TEXT NOT NULL | 判定时刻（带偏移 ISO） |
| universe_id | TEXT NOT NULL | 证券池标识 |
| digest | TEXT NOT NULL | 全清单行级摘要排序后 SHA-256 |
| status | TEXT NOT NULL DEFAULT 'frozen' CHECK IN (frozen/superseded) | supersede 只改此列（C06-1 存储侧） |
| created_at | TEXT NOT NULL | |
| 索引 | idx_snapshot_as_of(as_of, decision_at) | 头表查询路径 |

### 1.2 `snapshot_item`（快照清单，★B：点时查询的输出行）

| 列 | 语义 |
|---|---|
| id / snapshot_id REFERENCES snapshot(snapshot_id) | ★ |
| domain / instrument_id | ★域/标的（唯一约束 (snapshot_id, domain, instrument_id)：点时选择一行） |
| clean_revision_id REFERENCES clean_revision(id) | 可空=缺口（T05 修订链） |
| raw_revision_id REFERENCES raw_revision(id) | 原始层溯源 |
| event_at / valid_from / valid_to | 事件时间与有效区间（valid_from=事件市场日；valid_to=NULL 开放区间） |
| published_at / ingested_at | 冻结时刻的可见性双时刻（血缘） |
| reconstruction | ★actual/rebuilt（历史重建单列；rebuilt 不进严格发布验证） |
| digest_partial | 行级摘要（全清单 digest 的构成单元） |
| 索引 | idx_snapshot_item_snapshot(snapshot_id, domain, instrument_id)、idx_snapshot_item_clean(clean_revision_id) |

### 1.3 `snapshot_gap`（不可用理由清单，★B/A06 excluded）

| 列 | 语义 |
|---|---|
| id / snapshot_id / domain / instrument_id | instrument_id 可空=全域缺口 |
| reason | ★CHECK IN (UNAVAILABLE_AT_TIME / CONFLICT / NO_REVISION / RECONSTRUCTION_ONLY) |
| detail | 人读说明（含最早入库时刻/隔离依据） |
| 索引 | idx_snapshot_gap_snapshot(snapshot_id, domain) |

### 1.4 `event_ledger`（公司行动事件账，★B 语义层核心）

| 列 | 语义 |
|---|---|
| id / instrument_id | ★标的 |
| event_type | ★CHECK IN (split/dividend/announcement/correction) |
| event_date | 除权日/生效日 |
| split_ratio / dividend_per_unit | 如 '1:4' / 每份派息（十进制字符串口径由 B 语义层定，存储 TEXT） |
| published_at | NOT NULL 公告时刻=市场可见 |
| ingested_at | NOT NULL 本系统可见 |
| source_raw_id REFERENCES raw_revision(id) / source_provider | 溯源 |
| confidence | ★confirmed/pending/suspected，DEFAULT 'pending'（疑点阻断键：pending/suspected 阻断跨事件研究——阻断判定归 B） |
| notes | |
| 索引 | idx_event_ledger_instrument(instrument_id, event_date)、idx_event_ledger_confidence(confidence) |

## 2. 点时选择规则说明（05 条款实现，★B 同语义）

`freezeSnapshot`（src/server/snapshot/store.ts）：

1. **候选**：输入 clean_revision ids（T05 修订链），按 (domain, instrument_id) 分组。
2. **可见性**：max(publishedAt, ingestedAt) ≤ decisionAt（publishedAt 缺失时按 ingestedAt，
   不猜采集时间——R06「旧 K 不猜采集时间」）。
3. **有效区间**：日 K 语义 = 事件市场日 ≤ asOf（快照不引用未来行——12 六项保护新增项）。
4. **选取**：合格行中 ingested_at 最新（同刻取 cleanId 最大=后写入）→ `actual` 行。
5. **无合格行**：
   - 无任何修订 → gap `NO_REVISION`（请求域整域无候选时 instrument_id=NULL 全域缺口）；
   - 仅当日晚到（入库 > 判定时刻但未跨市场日）→ gap `UNAVAILABLE_AT_TIME`，不进清单；
   - 仅回补历史（采集晚于事件市场日，当时无采集记录）→ 清单行 `reconstruction='rebuilt'`
     + gap `RECONSTRUCTION_ONLY`，不冒充当时可用、不进严格发布验证；
   - 唯一/任一合格行被质量隔离（clean_revision.isolated=1）→ gap `UNAVAILABLE_AT_TIME`。
6. **冲突**：conflict(open) 同域同标的 → 整组排除 + gap `CONFLICT`（不冒充可用，原值在 conflict 表）。
7. **digest**：行级 digest_partial（cleanId+rawId+domain+instrument+eventAt+reconstruction+payload
   的规范化 JSON SHA-256）集合排序后 SHA-256——行集相同则 digest 相同。
8. **幂等**：同 asOf+decisionAt+universeId+「点时可见 revisionIds 子集」→ 返回已有 snapshotId。
9. **supersede**：只 UPDATE snapshot.status 一列；digest/item/gap 永不修改（C06-1 存储侧）；
   重复 supersede 幂等。

`pointInTimeQuery`：按 snapshotId（可选 domain/instrumentId 过滤）返回冻结行
（含 reconstruction 标记 + payload_std 透传）——T06-C 运行链与 B 语义层消费。
`appendEventLedger`：事件账写入（confidence 缺省 pending，如实落库）。

## 3. ★契约点清单（B worker 依赖，不得改名）

| 契约点 | 表.字段/枚举 | 说明 |
|---|---|---|
| ★1 | snapshot.snapshot_id / as_of / decision_at / universe_id / digest / status | 头表读键；status frozen/superseded |
| ★2 | snapshot_item.snapshot_id / domain / instrument_id / clean_revision_id | 点时查询输出行；clean_revision_id 关联 T05 修订链 |
| ★3 | snapshot_item.reconstruction | actual/rebuilt——历史重建单列；rebuilt 不进严格发布验证（B 判定依据） |
| ★4 | snapshot_gap.reason | UNAVAILABLE_AT_TIME/CONFLICT/NO_REVISION/RECONSTRUCTION_ONLY（A06 excluded 语义） |
| ★5 | event_ledger.instrument_id / event_type / event_date / split_ratio / dividend_per_unit / published_at / ingested_at / confidence | B 语义层核心；confidence pending/suspected 阻断跨事件研究（05「事件待核时封锁跨事件研究」） |
| ★6 | event_ledger.source_raw_id → raw_revision(id) | 事件溯源到 T05 原始层 |

## 4. A06 API 与挂载步骤（★主管必读——T05-B 教训）

文件：`src/server/snapshot/routes.ts`（独立 router，依赖注入 db/now/minAvailableRows/traceId）。

| 端点 | 语义 |
|---|---|
| POST /api/v2/snapshots | { asOf, decisionAt, universeId, domains, revisionIds } → 201 { snapshotId, digest, excluded }；幂等同输入 200；400 非法输入（INVALID_SNAPSHOT_INPUT/INVALID_ASOF/INVALID_DECISION_AT/INVALID_REVISION_IDS，附 code+retryable+field）；422 UNAVAILABLE_AT_TIME/CONFLICT（清单零可用行时，excluded 显式列缺口；存储侧仍落快照与 gap 供复盘）；422 data 内附 snapshotId 便于重冻对照 |
| GET /api/v2/snapshots/:id | 头 + 清单摘要（items 行级摘要）+ gaps；404 SNAPSHOT_NOT_FOUND |
| GET /api/v2/snapshots/:id/items?domain=&instrument= | 点时查询行（含 reconstruction；rebuilt 存在时 degraded=true + RECONSTRUCTION_PRESENT） |
| POST /api/v2/snapshots/:id/supersede | 标记 superseded（404 未登记；幂等） |

**挂载步骤（集成时主管执行，index.ts 不在本批改动）**：

```ts
// 1) import 区（A05 import 旁）：
import { createSnapshotRouter } from "./snapshot/routes.js";
// 2) createApp() 内、app.use(createQualityRouter(...)) 一行之后：
app.use(createSnapshotRouter({ db: getDb() }));
```

本批已在测试中验证 router 独立可用（:memory: 夹具库 + 临时端口 HTTP 断言）；
**不挂载则部署态 404（T05-B 实际教训）——集成 PR 必须含上述两行**。

## 5. 先红证据（先红后绿，S0 固化标准）

- 索引：`scratch/evidence/t06a-red-index.md`（破坏矩阵：用例→注入点→断言内容）
- 红日志：
  - `t06a-red-v13-full.log`：7 用例 6 红 1 绿（红因 TARGET_SCHEMA_VERSION 12!==13 / no such table: snapshot）
  - `t06a-red-store-full.log`：14 用例全红（store.ts 不存在）
  - `t06a-red-api-full.log`：6 用例全红（routes.ts 不存在）
- 绿日志：`t06a-green-full.log`（451=446 过+0 败+5 跳过，27/27 新用例绿）

## 6. 迁移演练证据（四段校验 + 防呆守卫）

- 脚本：`scripts/migration-v13-rollback.ts`（沿 T03-D/T05-A 模式；外部副本模式同走
  `assertIsolatedPath` 双保险守卫）
- 演练（隔离库）：`scratch/evidence/t06a-rollback-drill.log` + `t06a-rollback-drill.json`
  - 段1 备份健康：backupUserVersion12 / IntegrityOk / NoFkViolations = true
  - 段2 迁移零改：oldSchemaEqual / oldCountsEqual / oldContentEqual（既有 20 表逐表）= true
  - 段3 还原重放：replaySchemaEqual / replayContentEqual = true
  - 段4 增量重放：incrementalSchemaEqual / incrementalContentEqual = true（v12 中点 → v13）
  - RESULT=PASS（18/18 checks）
- 防呆守卫复验（命令留痕于交付过程）：`data/` 布局拒绝 ✓、生产绝对路径
  `/Users/minkey/智能体工作空间/orca-Lianghua/data/dashboard.db` 拒绝 ✓、同文件拒绝 ✓

## 7. 自测与证据（S0 固化标准）

| 项 | 基线 | 本批 | 证据 |
|---|---|---|---|
| tsc | 0 错 | **0 错** | t06a-tsc.log（exit 0） |
| Node 全量 | 424=419+0+5 | **451=446+0+5**（新增 27 用例；只增不减 ✓） | t06a-green-full.log |
| pytest（sidecar） | 56 | **56 passed**（侧车零改动 ✓） | t06a-pytest.log |
| Playwright（隔离库） | ALL PASS | **ALL CHECKS PASSED ✓**（DB_DIR tmpdir 隔离） | t06a-playwright.log |
| 生产库零写入 | uv=12, SHA 3c943d05…ec64 | **前后一致**；v13 表存在性=0 | t06a-prod-before.txt / t06a-prod-after.txt |
| 先红证据 | — | 26 红 1 基线绿（27 新用例） | t06a-red-index.md + t06a-red-*.log |
| 回退演练 | — | 四段 PASS + 守卫 PASS | t06a-rollback-drill.log/.json |

### 测试基线变更说明（只增不减的边界内）

`TARGET_SCHEMA_VERSION` 12→13，4 个旧测试文件各 1 处硬编码版本断言随版本演进更新
（等值断言 12→13，断言数量未减少、语义为「版本只增不减」链）：
- tests/migration-v9.test.ts、tests/migration-v11.test.ts、tests/postclose.test.ts、tests/q2-registry.test.ts
其余 27 个测试文件零改动。

## 8. 实现文件清单（红线自查）

| 文件 | 动作 | 红线 |
|---|---|---|
| src/server/migrations.ts | 追加 v13 段 + TARGET 12→13 | ✅ 只追加，不改既有段 |
| src/server/snapshot/store.ts | 新增 | ✅ 新文件（snapshot/ 目录） |
| src/server/snapshot/routes.ts | 新增 | ✅ 新文件（独立 router，未挂载） |
| scripts/migration-v13-rollback.ts | 新增 | ✅ 新文件（回退脚本） |
| tests/migration-v13-helpers.ts / migration-v13.test.ts / t06a-snapshot-store.test.ts / t06a-snapshot-api.test.ts | 新增 | ✅ 测试只增 |
| tests/migration-v9.test.ts 等 4 文件 | 版本断言 12→13 | ✅ 等值随版本演进，数量不减 |
| index.ts / scan.ts / 侧车 / 业务文件 | **零改动** | ✅ |

## 9. 遗留风险与移交

1. **挂载遗漏风险**：A06 router 未挂载（红线：不改 index.ts）。集成 PR 必须加 §4 两行，
   否则部署态 404（T05-B 教训重演）。
2. **v12 存量旧 K 无采集时刻**：kline_day 只有 updated_at（覆盖即变），不构成 ingested_at。
   本批不猜（R06）；旧 K 进快照须先经 T05 修订链（raw/clean）落 ingested_at，冻结清单才有血缘。
   快照清单目前只接受 clean_revision ids 输入——旧 K 未经修订链的点时重建属后续批次。
3. **valid_to 语义**：本批 valid_to=NULL 开放区间；后续修订进新快照时闭合前版区间由 B 语义层/
   T06-C 决定（存储侧已留列）。
4. **422 后重冻语义**：422 响应含 snapshotId（快照已落库作审计）；次日重冻同 asOf+decisionAt
   会幂等命中该快照而非新建。若需「次日重冻取新批次」应推进 decisionAt（新幂等键）——建议
   集成方明确调用口径（见 scratch/s1-t06a-report.md §2 规则 5：当日晚到次日重冻即 actual）。
5. **event_ledger 无种子**：公司行动事件全部由运行层（B/后续接入）写入，本批零虚造；
   confidence 判定（原文核对）归 B。
6. **测试夹具日历简化**：有效区间按「事件市场日 ≤ asOf」实现，未引交易日历（缺口域场景
   由 gap 显式表达）；日历联动留 T06-C。

## 10. 红线自查

- ✅ 只做 T06-A 存储层（index.ts/scan.ts/advice.ts/侧车零改动）
- ✅ 不接新数据源
- ✅ 不动生产库（只读核验；SHA-256 前后一致；演练全在 os.tmpdir()）
- ✅ 不合并 main、不 push main
- ✅ 数据不虚造（缺口显式列 gap；event_ledger 零种子；旧 K 不猜采集时间）
- ✅ 测试只增不减（424→451；pytest 56 不变）
- ✅ SQLite 单一写入方（snapshot 三表写入单事务；不并行多写）
