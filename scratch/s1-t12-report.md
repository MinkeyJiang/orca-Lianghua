# S1-T12 报告：观察与偏好（observation 模块本体）

- 分支：`MinkeyJiang/s1-t12`（基线 main@f89b46f，未合并 main、未 push main）
- 日期：2026-12-24
- 状态：**完成**（模块本体交付；index.ts 挂载留批2 随 T11——挂载步骤见 §4）
- 侧车：零改动（`git diff sidewinder/` 为空；pytest 56 passed 证明）
- 生产库：零写入（SHA-256 前后一致 `3c943d05…ec64`；全部演练在 os.tmpdir()/:memory:）

---

## 1. v14 表结构说明（任务书 §1 逐表对照）

`src/server/migrations.ts` 追加 v14 段（`TARGET_SCHEMA_VERSION` 13→14），全部语句在
`runMigrations` 既有事务框架内：中途失败原子回滚、最后推进 `user_version`、重复执行幂等
（CREATE TABLE IF NOT EXISTS + 索引 IF NOT EXISTS）。无 legacy/种子（全新表，v13 数据零迁移）。

### 1.1 `observation`（观察条件行——07 A12 字段 + 05 留存语义）

| 列 | 类型/约束 | 语义 |
|---|---|---|
| id | INTEGER PK AUTOINCREMENT | |
| instrument_id | TEXT NOT NULL | ★标的（规范化市场前缀代码 SH510500 等；与自选独立，不写 watchlist） |
| source_ref | TEXT 可空 | ★条件来源引用（如「公告」「自拟」；可空=自拟，不虚造来源） |
| condition | TEXT NOT NULL | ★JSON 条件结构（kind + 参数；结构校验在 API/store 层，非法 400） |
| condition_canonical | TEXT NOT NULL | canonical JSON（键排序递归）冗余存证：同语义条件键序不同视为同一条 |
| condition_digest | TEXT NOT NULL | ★幂等键：canonical(condition) SHA-256——同 instrument+condition 重复创建返回原记录 |
| expires_at | TEXT 可空 | ★到期时刻（ISO 带偏移；NULL=长期观察不过期） |
| review_note | TEXT 可空 | 备注（创建时写入；PATCH 可改） |
| revision | INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0) | ★修订号：每次成功 PATCH +1（乐观留痕） |
| status | TEXT NOT NULL DEFAULT 'active' CHECK IN (active/archived) | ★归档不删行（05 留存语义：行永不物理删除，条件/来源/创建时间原样保留） |
| created_at / updated_at | TEXT NOT NULL | |
| 索引 | idx_observation_instrument(instrument_id, status)；idx_observation_condition_digest(instrument_id, condition_digest)；idx_observation_expires(expires_at)；**UNIQUE 索引 idx_observation_active_unique(instrument_id, condition_digest) WHERE status='active'** | 部分唯一索引只约束 active 行：归档后同条件可重建新观察（旧归档行留存，不违反幂等语义） |

> [!NOTE]
> 幂等键设计取舍：重复条件「返回原记录」只对 **active** 行生效（07 A12 重复条件语义指活观察）。
> 存档后同条件重建是合法的新观察（归档行保留为历史），故 UNIQUE 用部分索引而非全表唯一。

### 1.2 `preferences`（用户偏好键值）

| 列 | 类型/约束 | 语义 |
|---|---|---|
| id | INTEGER PK AUTOINCREMENT | |
| user_key | TEXT NOT NULL DEFAULT 'local' | 单用户部署恒 'local'；留列支持多用户扩展 |
| pref_key | TEXT NOT NULL | ★偏好键（density 密度、defaultExpiryDays 等；API 层白名单校验） |
| pref_value | TEXT NOT NULL | ★JSON 序列化标量值 |
| created_at / updated_at | TEXT NOT NULL | |
| 约束 | UNIQUE(user_key, pref_key) | 同键覆盖写入（upsert）不重复建行 |
| 索引 | idx_preferences_user_key(user_key, pref_key) | |

---

## 2. A12 schema（07 A12 接口对照）

文件：`src/server/observation/routes.ts`（独立 router，依赖注入 db/now/traceId；未挂载）。
共用规则：v2 JSON 信封 ok/degraded/reason/traceId/data；错误附 code。

| 端点 | 语义 |
|---|---|
| GET /api/v2/observations?status=&instrument= | 200 列表（data.count + observations[]）；status∈{active,archived} 过滤（非法值 400 INVALID_STATUS）；instrument 过滤 |
| GET /api/v2/observations/review/due | ★C12 到期复核提示：只读返回 active 且 expires_at ≤ now 的行（degraded=true + OBSERVATION_REVIEW_DUE）；**不改状态、不写任何表、不触发扫描** |
| POST /api/v2/observations | 201 创建（201 {…created:true}）；**重复条件返回原记录**（200 + reason=OBSERVATION_EXISTS + created:false，不重复建）；非法条件 400 INVALID_CONDITION；非法代码 400 |
| PATCH /api/v2/observations/:id | 更新 note / 归档（action:"archive"）；每次成功 revision+1；**过期只读**：expires_at < now 的行 409 EXPIRED_READ_ONLY（零写入）；404 OBSERVATION_NOT_FOUND；空 PATCH 400 |
| GET /api/v2/preferences | 偏好读回（data.preferences 键值对象） |
| PATCH /api/v2/preferences | 密度等偏好持久化：白名单键（density: compact/cozy/comfortable；defaultExpiryDays: 1..365 整数）逐键校验（未知键 400 INVALID_PREFERENCE_KEY / 值非法 400 INVALID_PREFERENCE_VALUE），事务内逐键 upsert（同键覆盖不重复建行），返回全部偏好（局部更新语义：未传键保留） |

条件结构校验（400 INVALID_CONDITION，非法字段/无证据来源拦截在 POST 入口）：

| kind | 必需参数 | 校验 |
|---|---|---|
| price_above / price_below | value | 有限数且 ≥0 |
| pct_change_within_days | pct, days | pct ∈ [-100,100] 有限数；days ∈ [1,365] 整数 |
| volume_above | value | 有限数且 ≥0 |
| note_only | —（纯人工留意） | — |

未知 kind、缺参数、类型错、值越界、**条件对象携带未知字段**、条件非对象、非法 instrument_id → 400。
canonical 化键序无关（{kind,value} 与 {value,kind} 同 digest），数组保持顺序（组合语义有序）。

---

## 3. C12 对照表（任务书 §1 逐条）

| C12 要求 | 实现 | 证据 |
|---|---|---|
| 同一标的同时自选与观察共存 | 观察模块零 `watchlist` 表读写（store.ts 全文无 watchlist 字样；路由层也不挂 watchlist 路径） | t12-observation-store.test.ts C12-1/C12-2；t12-observation-api.test.ts API-1/API-8 |
| 移出自选后观察保留 | 自选 DELETE 走既有 watchlist 路径，observation 行原样保留且列表可读 | API-8（DELETE 后 GET 仍返回该观察 active） |
| 重复条件返回原记录 | 同 instrument + 同 canonical digest 的 active 行命中即返回（created=false，200；不 INSERT） | IDEM-1 / API-2（含键序不同语义相同命中） |
| 过期只读 | store.isExpired（expires_at < now）→ PATCH/归档一律 409 EXPIRED_READ_ONLY，零写入（revision 不变） | EXP-1 / API-5 |
| 到期只出复核提示 | listReviewDue 只读过滤 + GET /observations/review/due；不改 status、revision 不动 | NOSCAN-2 / API-7 |
| 非法条件 400 | validateCondition 白名单校验（kind/参数/未知字段）+ 代码规范化 | 400-1 / 400-2 / API-3 |
| 无扫描写入（硬性） | observation 模块全文件零 `scan_results`/`scan_jobs`/`job` 表写入；测试以逐字节比对证明 CRUD 全链后扫描面零变化 | NOSCAN-1/NOSCAN-2 / API-7 |
| 规则写权限独立 | 模块不 import risk.ts、不读写 risk_rules 表（grep 证明）；观察条件修改与风控规则修改权限面互不相交 | 见 §8 文件清单 |

## 3b. 破坏矩阵（注入点：实现文件:行为 → 破坏方式 → 用例）

| 用例 | 注入点 | 破坏方式（模拟回归） | 断言内容 |
|---|---|---|---|
| C12-1 | store.ts createObservation（若 INSERT watchlist） | 观察创建顺带写自选表 | watchlist 行数零变化 |
| C12-2 | store.createObservation（若回写 watchlist）/archive | 归档观察删除自选行 | 自选行数不变 |
| IDEM-1 | store.ts 重复条件 SELECT（status='active' 子句） | 重复条件新建第二行 | 同 id 返回 + count=1 + created=false |
| IDEM-2 | migrations.ts idx_observation_active_unique | 部分唯一索引改全表唯一 → 归档后无法重建 | 归档后重建是新 id |
| EXP-1 | store.ts isExpired / updateObservation 过期分支 | 过期行照常 PATCH | 409 + note/revision 零变化 |
| EXP-2 | listObservations status 过滤 | 过滤失效 | active/archived 计数正确 |
| NOSCAN-1 | store/routes 任意写 scan_results 的路径 | 观察 CRUD 触发扫描写入 | scan_results 逐字节零变化 |
| NOSCAN-2 | listReviewDue（若改 status/revision） | 到期自动推进状态 | 到期仅提示；revision/status 零变化 |
| 400-1/2 | condition.ts validateCondition | 未知 kind 放行 / 参数缺校验 | 400 + 零落库 |
| API-2 | routes.ts POST 幂等分支 | 重复条件 201 新建 | 200 同 id |
| API-5 | routes.ts PATCH 404/过期分支 | 404 误 200 / 过期可改 | 404 OBSERVATION_NOT_FOUND / 409 EXPIRED_READ_ONLY |
| API-6 | routes.ts preferences upsert | 同键重复建行 / 未传键被清空 / 非法键放行 | 单行覆盖 + 局部更新 + 400 |
| API-7 | routes.ts（任何 job/scan 写入） | 观察 CRUD 触发 job | scan_results 逐字节一致 + job 行 0 |
| v14 迁移 7 用例 | migrations.ts v14 段 | 缺表/缺列/非幂等/原子性破坏/版本不推进 | 见 §5 迁移用例清单 |

---

## 4. ★挂载步骤（批2 主管随 T11 执行——本批不改 index.ts，T05-B 教训）

文件：`src/server/observation/routes.ts`（独立 router，依赖注入 db/now/traceId）。
**不挂载则部署态 404（T05-B 实际教训）——集成 PR 必须含以下两行**：

```ts
// 1) import 区（createQualityRouter / createSnapshotRouter import 旁）：
import { createObservationRouter } from "./observation/routes.js";

// 2) createApp() 内、app.use(createSnapshotRouter(...)) 一行之后：
app.use(createObservationRouter({ db: getDb() }));
```

挂载后可用端点：GET/POST `/api/v2/observations`、GET `/api/v2/observations/review/due`、
PATCH `/api/v2/observations/:id`、GET/PATCH `/api/v2/preferences`。

---

## 5. v14 迁移与回退证据（四段校验 + 防呆守卫）

- 迁移：`runMigrations` 既有事务框架（DDL+user_version 同事务；中途失败原子回滚不推进版本；
  IF NOT EXISTS 幂等；崩溃重试零重复）。**v13→v14 存量零丢失**：夹具断言既有 24 表逐行
  完全一致（含 v11 种子/v9 业务行/v13 快照行）+ 旧表建表 SQL 逐字节不变。
- 回退脚本：`scripts/migration-v14-rollback.ts`（沿 T03-D/T05-A/T06-A 模式）
  - 演练（隔离库）：`scratch/evidence/t12-rollback-drill.log` + `t12-rollback-drill.json`
    - 段1 备份健康（v13：integrity/fk/版本）= true
    - 段2 迁移零改：oldSchemaEqual / oldCountsEqual / oldContentEqual（既有 24 表逐表）= true
    - 段3 还原重放：replaySchemaEqual / replayContentEqual = true
    - 段4 增量重放：incrementalSchemaEqual / incrementalContentEqual = true（v13 中点 → v14）
    - **RESULT=PASS（19/19 checks）**
  - 防呆守卫复验：`data/` 布局拒绝 ✓、生产绝对路径 `/Users/minkey/智能体工作空间/orca-Lianghua/data/dashboard.db` 拒绝 ✓、同文件拒绝 ✓

---

## 5. 先红后绿证据（S0 固化标准）

- 索引：`scratch/evidence/t12-red-index.md`（用例→注入点→断言）
- 红日志（基线 commit df82263，红状态先于实现入库）：
  - `t12-red-v14-mig-full.log`：7 用例全红（ERR_MODULE_NOT_FOUND: condition.ts / TARGET!==13）
  - `t12-red-store-full.log`：11 用例模块级红（condition.ts/store.ts 缺失）
  - `t12-red-api-full.log`：8 用例模块级红（routes.ts 缺失）
- 绿日志：`t12-green-full.log`（528=523 过+0 败+5 跳过；26 新用例全绿）

---

## 6. 自测与证据（S0 固化标准）

| 项 | 基线 | 本批 | 证据 |
|---|---|---|---|
| tsc | 0 错 | **0 错**（exit 0） | t12-tsc.log |
| Node 全量 | 502=497+0+5 | **528=523+0+5**（新增 26 用例；只增不减 ✓） | t12-green-full.log |
| pytest（sidecar） | 56 | **56 passed**（侧车零改动，git diff sidewinder 为空 ✓） | t12-pytest.log |
| Playwright（隔离库） | ALL PASS | **ALL CHECKS PASSED ✓**（DB_DIR tmpdir 隔离；exit 0） | t12-playwright.log |
| 生产库零写入 | uv=13, SHA 3c943d05…ec64 | **前后一致**（全程只读核验；uv 仍 13） | t12-prod-before.txt / t12-prod-after.txt |
| 先红证据 | — | 26 新用例先红（3 日志） | t12-red-index.md + t12-red-*.log |
| 回退演练 | — | 四段 PASS + 守卫 PASS | t12-rollback-drill.log/.json |

### 测试基线变更说明（只增不减边界内）

`TARGET_SCHEMA_VERSION` 13→14，5 个旧测试文件各 1 处硬编码版本等值断言改为 `>= 13` 下界断言
（断言数量未减少；语义仍锁「版本只增不减且 ≥13」链，v14 侧由新测试锁定 =14）：
- tests/migration-v9.test.ts、migration-v11.test.ts、migration-v13.test.ts、postclose.test.ts、q2-registry.test.ts
其余 27+ 测试文件零改动。

---

## 7. 实现文件清单（红线自查）

| 文件 | 动作 | 红线 |
|---|---|---|
| src/server/migrations.ts | 追加 v14 段 + TARGET 13→14 | ✅ 只追加，不改既有段 |
| src/server/observation/condition.ts | 新增 | ✅ 新文件（observation/ 目录） |
| src/server/observation/store.ts | 新增 | ✅ 新文件（逻辑层，注入式） |
| src/server/observation/routes.ts | 新增 | ✅ 新文件（独立 router，**未挂载**） |
| scripts/migration-v14-rollback.ts | 新增 | ✅ 新文件（回退脚本+防呆守卫） |
| tests/migration-v14-helpers.ts / migration-v14.test.ts / t12-observation-store.test.ts / t12-observation-api.test.ts | 新增 | ✅ 测试只增 |
| tests/migration-v9/v11/v13、postclose、q2-registry 5 文件 | 版本断言 13→>=13 | ✅ 等值改下界，数量不减 |
| index.ts / watchlist.ts / scan.ts / portfolio / signal-tracker / quality / snapshot / 侧车 | **零改动** | ✅（index.ts 挂载留批2） |

## 8. C12 独立性证明（静态面）

- `src/server/observation/` 三文件 grep `watchlist`：**0 命中**（观察 CRUD 不触碰自选表）。
- grep `scan_results|scan_jobs|INSERT INTO job`：**0 写入**（无扫描写入硬性）。
- grep `risk_rules`：**0 命中**（规则写权限独立；观察不需要 risk_rules 写权限）。
- 运行时证明：NOSCAN-1/2、API-7（扫描面逐字节零变化 + job 表 0 行）。

## 9. 遗留风险与移交

1. **挂载遗漏风险**：A12 router 未挂载（红线：不改 index.ts）。批2 集成 PR 必须加 §4 两行
   （随 T11 工作台入口一并），否则部署态 404（T05-B 教训）。
2. **条件 kinds 面窄**：本批白名单 5 种（price_above/price_below/pct_change_within_days/volume_above/note_only）。
   前端观察面板（批2 T11）如需更多条件形态，扩 `OBSERVATION_CONDITION_KINDS` + 对应参数校验即可
   （新增 kind 不影响既有 digest/幂等键）。
3. **到期状态机未自动推进**：到期条件 status 保持 active，只出复核提示（C12「到期只出现复核任务提示
   （status 变更）」中 status 变更动作由用户显式 PATCH（归档/更新）触发——自动批量过期留后续批
   （避免定时器这一「无扫描写入」红线边界）。
4. **preferences 值域白名单小**：density(3 值)/defaultExpiryDays(1..365)；新增偏好键需同时扩
   routes.ts PREF_KEYS 白名单（非法键 400 保护不会自动放行新键）。
5. **条件评估引擎不在本批**：观察条件到期只提示人工复核；条件与行情数据联动评估（触发判定）
   不属 T12 本体（任务书无扫描写入红线），后续批次如需须单独立项。

## 10. 红线自查

- ✅ 只做 T12 本体（挂载留批2；index.ts 零改动）
- ✅ 不改 watchlist.ts 既有行为与并行面文件（portfolio/signal-tracker/quality/snapshot/scan 零改动）
- ✅ 无扫描写入（scan_results/scan_jobs/job 零写入，运行时+静态双证明）
- ✅ 自选与观察独立（C12 主场景测试绿）
- ✅ 规则写权限独立（不读写 risk_rules）
- ✅ 不接新源（模块零外呼，无 fetch）
- ✅ 不动生产库（只读核验；SHA-256 前后一致；uv=13 未变；全部演练在 os.tmpdir()）
- ✅ 不合并 main、不 push main（分支 MinkeyJiang/s1-t12）
- ✅ 数据不虚造（到期仅提示不自动判定；条件校验 400 不静默丢弃）
- ✅ 测试只增不减（502→528=523 过+5 跳；pytest 56 不变）
- ✅ SQLite 单一写入方（observation/preferences 写入走 getDb 单连接；测试夹具隔离库）
