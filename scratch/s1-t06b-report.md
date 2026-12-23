# S1-T06B 报告：事件账与复权冻结（语义层）

分支 `MinkeyJiang/s1-t06b`（基 main@4ab71af，语义提交 `50975d9`）。纯语义层：
`src/server/snapshot/events.ts` + `src/server/snapshot/adjustFreeze.ts` 两个纯库模块 +
26 个新测试用例，零路由零接线（A/C 消费方式见 §6）。

## 1. S0 固化标准对照

| 项 | 基线 | 本批 | 证据 |
|---|---|---|---|
| tsc | 0 错 | **0 错** | 全量 `tsc --noEmit` 通过 |
| Node 测试 | 424（419 过+5 跳过） | **450（445 过+5 跳过 0 红）＝424+26 只增不减** | scratch/evidence/t06b-green-full.log |
| pytest（侧车） | 56 | **56 passed, 1 warning**（侧车零改动） | scratch/evidence/t06b-pytest.log |
| Playwright | 隔离库全绿 | **ALL CHECKS PASSED ✓**（VERIFY_PORT=3990 + DB_DIR 隔离库，必跑补上 T05-B 漏跑教训） | scratch/evidence/t06b-playwright.log |
| 生产库零写入 | SHA-256 3c943d05…07ec64 uv=12 | **前后 SHA-256/mtime/行数/user_version 全一致** | scratch/evidence/t06b-prod-readonly.txt |
| 先红证据 | — | 9+8 用例逐条先红入 git | scratch/evidence/t06b-red-*.log + t06b-red-index.md |

测试只增不减：新增 tests/t06b-events.test.ts（9 用例）+ tests/t06b-breakmatrix.test.ts（8 用例），
既有 424 用例零删改；既有业务文件（scan.ts/klines.ts/quant/ 等）与 quality/ 零改动
（`git status` 仅新增文件）。

## 2. 语义模块结构

### src/server/snapshot/events.ts（事件账语义）
- **registerEvent**：登记公司行动事件。不虚造三闸：①source_raw_id 与 source_provider
  全空 → 422（无证据不入账）；②source_raw_id 引用在 raw_revision 不存在 → 422
  （虚造来源引用拒绝）；③ingested_at < published_at → 422（时刻序：本系统可见不早于
  市场可见）。confidence 缺省 pending（保守：未经核实不进研究）。
- **gateCrossEventResearch / gateRawPriceView**：疑点阻断键。研究区间
  [from,to] 覆盖事件日且该事件 confidence ∈ {pending, suspected} → 复权研究
  `422 EVENT_PENDING`；封锁精确到事件区间（区间不含事件日不误伤）；原价查看
  恒放行（05：阻断只限复权研究）。
- **checkFactorCoverage / gateAdjustResearch**（C06-2）：逐日枚举区间，缺因子日逐日
  列出；复权研究闸门 = 疑点事件先判（R06 优先）→ 因子覆盖 → 缺失则
  `422 UNAVAILABLE_AT_TIME`，reason 明确指向缺失区间（逐日列出）；因子覆盖判定经
  `hasFactorOn` 注入（A 的 clean_revision 因子域查询/夹具替身均可接入，语义层不直连业务表）。
- 枚举锁定：EVENT_TYPES = split|dividend|announcement|correction；
  CONFIDENCES = confirmed|pending|suspected。

### src/server/snapshot/adjustFreeze.ts（复权冻结）
- **parseSplitRatio / deriveFactorsFromEvents**：事件账 → 逐日 hf 因子导出
  （"1:2"→×2，事件日当日生效，多事件累乘；非拆分事件不产生倍数）。
- **adjustedRowsFromEvents**：事件账 + 原始 K 行 → 构造带 adjFactor 的行喂
  klines.ts 现有 `applyAdjust`（**不改算法**，事件账驱动）。
- **verifySplitNav**（C06-3）：双断言——①市值守恒（unitsBefore×navBefore ==
  unitsAfter×navAfter）；②事件账倍数 == 行情跳变（错比必须暴露，见 §5 破坏矩阵 BM-8：
  错比时「事件账口径市值」300×(10/3)=1000 恰好自补偿，单查守恒会漏报）。
- **freezeAdjustSnapshot**（C06-1 快照侧语义）：只收 max(publishedAt, ingestedAt) ≤
  decisionAt 的事件（05 点时条款）；digest = 可见事件行级摘要排序后 SHA-256（64 hex）；
  snapshot_id = `snap-<asOf>-<digest 前 8 位>`；同输入幂等复用（已存在 snapshotId
  零 UPDATE——旧快照行/digest 永不修改）。

## 2. ★契约核对清单（请主管与 A worker 核对）

本语义层消费的 v13 表/列/枚举（**全部按任务书共享契约原样，未改名**）：

| 表 | 用到的列 | 语义层消费方式 |
|---|---|---|
| `snapshot` | snapshot_id（UNIQUE，格式 `snap-<YYYY-MM-DD>-<8hex>`）/ as_of / decision_at / universe_id / digest（SHA-256 hex 64 位）/ status('frozen') / created_at | freezeAdjustSnapshot 读写 |
| `snapshot_item` | snapshot_id / domain='event' / instrument_id / clean_revision_id=NULL / raw_revision_id=NULL / event_at=事件日 / valid_from=事件日 / valid_to=NULL(开放) / published_at / ingested_at / reconstruction='actual' / digest_partial(SHA-256 前 16 位) | freezeAdjustSnapshot 写入 |
| `snapshot_gap` | ——（本批未写 gap 行：缺口场景由 A 的 freezeSnapshot 落，语义层预留 reason 枚举） | 未消费 |
| `event_ledger` | instrument_id / event_type / event_date / split_ratio / dividend_per_unit / published_at / ingested_at / source_raw_id(REFERENCES raw_revision.id) / source_provider / confidence / notes | registerEvent 写；listEvents/eventConfidenceOf 读 |
| `raw_revision`（v11） | id（registerEvent 存在性校验 + source_raw_id 外键目标） | 只读 |
| `clean_revision`（v11） | ——（因子覆盖经 hasFactorOn 注入接 A 的 clean_revision 因子域查询） | 间接消费 |

注意点（给 A 的两条对齐请求）：
1. `snapshot_item.domain` 本模块用固定值 `'event'`（事件账域）；A 若对 domain 有
   枚举约束请放行该字面量或在 A06 文档补枚举。
2. `snapshot_item.reconstruction` 本模块恒 `'actual'`（事件账行无回补历史场景；
   rebuilt 语义属 A 的 K 线/因子域点时选择）。

## 3. C06 三验收对照

| 验收（12 C06） | 语义侧实现 | 测试 |
|---|---|---|
| 晚披露修订不影响原快照摘要 | freezeAdjustSnapshot 只收 max(published,ingested)≤decisionAt；旧快照幂等零 UPDATE | E4a + BM-5/BM-6 |
| 因子缺失原价可看、复权任务不可启动 | gateAdjustResearch 422 UNAVAILABLE_AT_TIME（reason 逐日指向）；gateRawPriceView 恒放行 | E2a/E2b + BM-4 |
| 拆分净值单独验证（100×10→200×5，市值均 1,000） | 事件账 split_ratio → deriveFactorsFromEvents → applyAdjust（hf 连续 10→10；qfq 归一 10→5）；verifySplitNav 双断言 | E3a/E3b + BM-7/BM-8 |

**applyAdjust 算法验证结论（不改算法）**：现有 applyAdjust 对拆分语义**正确**——
hf 口径下除权日 close×factor 序列连续（10→10），qfq 归一后历史价平滑（10→5×1/2=5…），
无「假跳空」复现；未发现算法缺陷，无需上报修复。唯一语义注意（已锁进测试）：
错比事件账会让「因子×份额」自补偿（300×(10/3)=1000），**单查市值守恒会漏报错比**，
必须叠加「事件账倍数 vs 行情跳变」与「复权序列连续性」双断言（verifySplitNav 已内置）。

## 4. 破坏矩阵（注入点=红转绿入口）

| 用例 | 注入点（文件:行） | 破坏方式 |
|---|---|---|
| E1b/E1c、BM-1 | events.ts:193 gateCrossEventResearch（confidence 过滤+covers） | 疑点放行 / 区间误包 |
| E1a | events.ts:193 放行分支 | confirmed 被误阻断 |
| BM-2 | events.ts:118 registerEvent 证据校验 | 无证据入账/虚造引用 |
| BM-3 | events.ts:108 时刻序校验 | 时刻倒挂放行 |
| E2a/E2b、BM-4 | events.ts:299 gateAdjustResearch | 缺因子静默放行 / code 错置 / reason 不指区间 |
| E4a、BM-5 | adjustFreeze.ts:206 freezeAdjustSnapshot visibleAt | 晚披露进旧快照 |
| E4b、BM-6 | adjustFreeze.ts:214 幂等复用分支 | 重复建 / 复建时 UPDATE 旧快照 |
| E3、BM-7 | adjustFreeze.ts:60 deriveFactorsFromEvents | 因子取倒 / 事件日 off-by-one / 漏乘 |
| E3b、BM-8 | adjustFreeze.ts:112 verifySplitNav 双断言 | 删错比断言 → 错比漏报（自补偿陷阱） |

## 4. 遗留风险

1. **digest 口径对齐**：语义层 digest=「可见事件行级摘要排序后 SHA-256」；A 的
   snapshotStore 对全清单（K/因子/成分等多域）求 digest。集成时若 A06 把 event_ledger
   纳入冻结清单，需用同一行级摘要规范（instrument|type|date|ratio|div|published|ingested|confidence）
   否则同事件集两实现 digest 不同——本模块导出了 snapshotDigest/itemDigestLine 供 A 复用。
2. **hasFactorOn 注入点**：C06-2 的因子覆盖判定由消费方接 clean_revision 因子域；
   T06-C 接线时把 `(db, code, date) → bool` 的真实查询传进来即可（本批不直连业务表，
   红线：不改既有业务文件）。
3. **事件账写入方**：registerEvent 是事件账唯一写入口，但「谁在何时登记真实事件」
   属 T06-C/后续批次（本批用 hermetic 夹具演示语义，不接新源、不虚造）。
4. 生产库 event_ledger 尚不存在（v13 未部署）——本批语义按契约先行，集成时随 A 迁移落库。

## 5. 挂载/集成说明（消费方式，T05-B 教训明示）

- **本批无路由、不改 index.ts**：两个模块是纯库（零全局态、db 句柄参数注入、hermetic）。
- **A（存储层）消费方式**：snapshotStore.freezeSnapshot 落 v13 表后，事件域冻结与
  digest 可复用 adjustFreeze.freezeAdjustSnapshot（同表契约）；event_ledger 表若 A 的
  v13 迁移未含，集成时以 tests/t06b-events.test.ts:47-66 内联 DDL 为准建表（★契约点已锁定）。
- **T06-C 接线方式**：扫描/回测启动前调
  `gateAdjustResearch(db, { instrumentId, from, to, hasFactorOn })` ——allowed=false 时
  按返回的 status=422 与 code（EVENT_PENDING / UNAVAILABLE_AT_TIME）透传 v2 信封；
  原价查看走 `gateRawPriceView`（恒放行，参数校验仍生效）；
  复权价计算用 `adjustedRowsFromEvents(rows, events, adjust)`（事件账驱动 applyAdjust）。
- 无需 `app.use` 挂载（无 router）；index.ts 零改动。

## 6. 证据索引

- 先红：scratch/evidence/t06b-red-{E1a,E1b,E1c,E2a,E2b,E3a,E3b,E4a,E4b,bm,full}.log + t06b-red-index.md（破坏矩阵）
- 绿：t06b-green-{E1a..E4b,bm,events-full,full}.log（全量 450，445 过+5 跳过 0 红）
- pytest：t06b-pytest.log（56 passed）；Playwright：t06b-playwright.log（ALL CHECKS PASSED，隔离库）
- 生产库零写入：t06b-prod-readonly.txt（前后 SHA-256/mtime/行数/user_version 一致）
- pytest 运行环境：/private/tmp/t05b-venv（T05-B 遗留隔离 venv，未装任何新包）
