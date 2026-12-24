# S1-T10 交付报告：跟踪与复盘（A10 tracking 分母口径）

基线：main@f89b46f · 分支 `MinkeyJiang/s1-t10`（隔离 worktree s1-t10）
日期：2026-12-24 · 执行：worker T10（task_8fa432b07567）· 监督：orca_session_id:4cc924c1
必读对照：04 R10+C10 · 07 A10 接口 · 01 E12 证据 · 12 C10

---

## 1. 结论速览

| 验收项 | 结果 |
|---|---|
| ① A10 `GET /api/v2/tracking` | ✅ `{jobId?, revisionId?, cursor, type, limit?}` → records、t1Date、t5Date、eligibleN（应回填数）、filledN{t1,t5}（已回填数）+ t1WinRate/t5WinRate/denominatorBasis/cursor；v2 信封（ok/degraded/reason/traceId/data）；非法参数 400（INVALID_JOB_ID / INVALID_REVISION_ID / INVALID_TYPE / INVALID_CURSOR）；有缺因行 degraded=true + reason=HAS_MISSING_REASONS |
| ② 分母口径（C10） | ✅ 各期限独立分母：3 候选 2 完成 T+1、1 完成 T+5 → filledN.t1=2 / filledN.t5=1（仅已回填进入各自分母）；eligibleN=登记在册 buy 候选数；胜率分母=已回填数 |
| ③ 停牌不顺延（C10/R10） | ✅ 市场日口径：先定位第 N 个市场交易日，再看该日有无该股 K 线；停牌 → T+N 留空 null + missingReason（`停牌或缺K线：T+N 市场日无有效收盘价（不顺延，不取第 6 日）`），不取第 6 日 |
| ④ 旧批次不重计 | ✅ 批次/版本隔离：jobId/revisionId 过滤；新批次（新 job）登记不改变旧批次分母（T03-B 事件认领延续）；跟踪行落 batch_job_id/revision_id/snapshot_id 可追溯 |
| ⑤ 市场日 vs K 行口径标注 | ✅ A10 输出 `denominatorBasis` 显式标注（`market-day` 市场日口径 + 停牌留空说明；旧 K 行顺延口径 closeAfterTradingDays 并存对照） |
| QA 数字 | tsc **0 错** · Node **509 = 504 pass + 0 fail + 5 skip**（基线 502 只增不减）· pytest **56 保持** · Playwright 隔离库全绿 · 生产库零写入（SHA-256 before=after=`3c943d05…ec64`） |

---

## 2. A10 API schema（GET /api/v2/tracking）

### 2.1 请求参数（全可选）

| 参数 | 类型 | 校验 | 说明 |
|---|---|---|---|
| `jobId` | 正整数 | 非法 → 400 INVALID_JOB_ID | 批次过滤（T03-B 事件认领的 job） |
| `revisionId` | 正整数 | 非法 → 400 INVALID_REVISION_ID | 修订链版本过滤 |
| `type` | 字符串 | `^[a-z_]{1,32}$/i`，非法 → 400 INVALID_TYPE | 信号类型过滤（buy） |
| `cursor` | 正整数字符串 | 非法 → 400 INVALID_CURSOR | 翻页游标（上一页最后一条 id；id 严格递增，不重不漏） |
| `limit` | 1~500 | 越界截断 | 默认 500 |

### 2.2 响应（v2 信封，参照 snapshot/routes.ts）

```jsonc
{
  "ok": true,                    // v2 信封
  "degraded": false,             // 有缺因行（停牌/缺价留空）→ true
  "reason": null,                // degraded 时 "HAS_MISSING_REASONS"
  "traceId": null,
  "data": {
    "records": [                  // 跟踪行（缺价/缺回填保留 null 与 missingReason，不推移日期）
      {
        "id": 1, "code": "SH600519", "strategy": "ma_cross",
        "signalDate": "2026-12-16", "signalType": "buy",
        "triggerPrice": 1700.0, "triggerPriceMissing": false, "riskDowngraded": false,
        "status": "done",         // tracking | done
        "t1Return": 1.23, "t1Date": "2026-12-17", "t1MissingReason": null,
        "t5Return": null, "t5Date": null, "t5MissingReason": "停牌或缺K线：T+5 市场日无有效收盘价（不顺延，不取第 6 日）",
        "batchJobId": 3, "revisionId": 12, "snapshotId": "snap-20261216-001"  // null=旧批次无引用，不虚造
      }
    ],
    "t1Date": "2026-12-17",       // T+1 最新市场日（已回填行最大 t1_date；无 → null）
    "t5Date": "2026-12-23",       // T+5 最新市场日（同上）
    "eligibleN": 3,               // 应回填数 = 登记在册 buy 跟踪行数（exit/blocked 不在此列）
    "filledN": { "t1": 2, "t5": 1 },  // 已回填数（各期限独立；C10）
    "t1WinRate": 50.0, "t5WinRate": null,  // 胜率分母=各自已回填数；零样本 null 不虚造
    "denominatorBasis": "market-day（市场日口径：T+N=触发日后第 N 个市场交易日收盘；停牌留空不顺延。……）",
    "cursor": null                // 有更多行 = 最后一条 id 字符串
  }
}
```

### 2.2.1 消费方式

- **T11 前端（不做，本批只出接口）**：读 `data.eligibleN/filledN` 渲染分母卡片，`records[].t5MissingReason` 非空时展示"停牌留空"标注（不展示第 6 日数据）；`denominatorBasis` 直接展示口径说明。
- **复盘/统计**：胜率一律用 `t1WinRate/t5WinRate`（分母=已回填数）；不要用 eligibleN 当胜率分母（那是应回填基数）。
- **批次对比**：`?jobId=N` 只看单批次；`?revisionId=N` 只看同一修订版本登记的信号（版本引用可追溯）。
- **翻页**：`cursor=<上次返回的 cursor>`；`records` 按 id ASC 稳定序。
- **降级识别**：`degraded=true` 表示返回里有"留空但有解释"的行（停牌/缺价），属正常语义非错误。

---

## 3. 分母口径说明（C10）

| 概念 | 口径 | 实现 |
|---|---|---|
| eligibleN（应回填数） | 登记在册的 **buy** 跟踪行数（每期限同基数）；exit/blocked 信号不进跟踪（登记侧 `judgement==='buy'` 过滤），离场/被拦截天然不在分母 | `trackingBatchQuery` 过滤后 records.length |
| filledN.t1 / filledN.t5（已回填数） | **各期限独立**：仅 t1_return 非空进 t1 分母、仅 t5_return 非空进 t5 分母。3 候选 2 完成 T+1、1 完成 T+5 → 两个分母分别 2 和 1（不互相污染） | `records.filter(r => r.t1Return != null).length`（t5 同理） |
| 胜率分母 | = 各自已回填数（不是 eligibleN）；零样本 → null 不虚造 | winT1/filledT1 |
| 批次隔离 | jobId/revisionId 过滤 → 旧批次分母不因新批次变化（旧批次不重计）；同 (code, signal_date, strategy) 跨批次仍一行（INSERT OR IGNORE），批次引用只在首插落值 | `batch_job_id = ?` / `revision_id = ?` WHERE |
| 口径标注 | `denominatorBasis="market-day"`：回填按市场交易日定位，停牌留空不顺延；旧 K 行顺延口径（closeAfterTradingDays）并存对照（E12：第 N 根 K 行 ≠ 第 N 个市场交易日） | 输出字段显式标注 |

**缺价保留 null 与 missingReason，不推移日期**：
- trigger_price 缺失（trigger_price_missing=1）→ 不回填不虚造，missingReason=`信号价缺失（trigger_price_missing=1）不回填不虚造`；
- 定位到第 N 市场日但该日无该股 K 线（停牌/缺行使）→ 该期限留空 null + missingReason=`停牌或缺K线…不顺延`；
- 市场日不足（日历尽头）→ missingReason=`市场日不足…`；
- 回填日期字段（t1_date/t5_date）只在有真实收盘时写值——**缺价不推移日期**。

---

## 4. 市场日 vs K 行口径（E12 对照）

| | 旧口径 closeAfterTradingDays（K 行，保留兼容） | 新口径 closeOnMarketDay/marketDayAfter（市场日，本批默认） |
|---|---|---|
| T+N 定义 | 触发日后第 N **根该股 K 线** | 触发日后第 N 个**市场交易日**收盘 |
| 停牌 | 被吞：顺延取下一根（停牌日缺失，第 5 根落在第 6 个市场日） | 留空 null + missingReason，不取第 6 日 |
| 差异 | 缺行使/停牌时两个口径给出不同日期与收益 | 显式标注 denominatorBasis，停牌差异可见 |
| 日历 | 不需要 | 缺省=剔除周六日近似（真实交易日历未接，后续可注入 `calendar` 参数；basis 已标 fallback 语义） |

测试对照：信号日 2026-12-16（周三）后市场日（近似剔除周末）= 12-17/18/21/22/23；旧测试种子 12-17..21 连续自然日含周末，新口径 T+5=12-23（signal-tracker.test.ts 3 个 backfill 用例已适配种子 K 线为市场日）。

---

## 5. 实现点清单（file:line）

### 5.1 `src/server/migrations.ts`

| 行 | 改动 |
|---|---|
| L16 | `TARGET_SCHEMA_VERSION = 14` |
| L966-991 | v14 迁移 `signal-tracker-batch-refs-v14`：signal_tracker 只增列 `batch_job_id INTEGER REFERENCES job(id)` / `revision_id INTEGER REFERENCES strategy_revision(id)` / `snapshot_id TEXT` / `t1_missing_reason TEXT` / `t5_missing_reason TEXT`（存量行 NULL=旧批次无留痕，不虚造引用）；索引 `idx_signal_tracker_batch` / `idx_signal_tracker_revision`；幂等 PRAGMA table_info 检查 |
| L994 | MIGRATIONS 数组追加 v14 |

### 5.2 `src/server/signal-tracker.ts`

| 行 | 改动 |
|---|---|
| L41-43, L109-111, L131-133 | TrackerRow/TrackerItem 扩展 batch_job_id/revision_id/snapshot_id；toItem 映射 |
| L199-243 | `registerSignalsFromJobEvents` 写批次/版本引用（取 job.strategy_revision_id / job.snapshot_id；INSERT OR IGNORE 首插落值） |
| L296-329 | 新增 `closeOnMarketDay`：市场日口径定位收盘，停牌/缺 K 线 null 不顺延；日历可注入，缺省剔除周六日近似 |
| L331-351 | 新增 `marketDayAfter`：定位第 n 个市场日（回填与输出共用） |
| L423-561 | `backfillTrackerReturns` 改市场日口径：先定位第 1/5 市场日再看该日 K 线；缺因写入 t1/t5_missing_reason（不覆写已有）；SELECT 补 t1_date/t5_date；backfilled 只在 return/date 进展时 +1（无新数据不空转，仅写缺因不计数）；done 仅 T+5 回填才结算 |
| L596-733 | 新增 `trackingBatchQuery`：分母聚合（eligibleN/filledN 独立/胜率分母=已回填数）、cursor 翻页（id> 游标）、jobId/revisionId/type 过滤、denominatorBasis 标注 |

### 5.3 `src/server/index.ts`

| 行 | 改动 |
|---|---|
| L577-628 | GET /api/v2/tracking 路由：参数校验（400 语义）→ trackingBatchQuery → v2 信封；缺因行 degraded=true + HAS_MISSING_REASONS |

### 5.4 测试（新增 + 适配）

| 文件 | 改动 |
|---|---|
| tests/t10-tracking.test.ts（新，7 用例） | C10 主场景分母 / 停牌不顺延 / 旧批次不重计 / 排除离场拦截 / 版本引用可追溯 / A10 API 信封 / A10 API 参数与 400 |
| tests/signal-tracker.test.ts | 3 个 backfill 用例 K 线改市场日种子；v6 列清单补 v14 追加 5 列 |
| tests/migration-v9.test.ts | 2 处 TARGET=14；2 处既有表结构用例改局部迁移 targetVersion:9 |
| tests/migration-v11.test.ts | 既有 15 表结构/升级/复跑用例改局部迁移 targetVersion:11（同 v9 模式：v12..v14 各自批内演进，锁定 v11 自身零改动旧表） |
| tests/migration-v13.test.ts | 同模式 targetVersion:13（3 处） |
| tests/migration-v9-fixtures.test.ts | 矩阵改局部迁移 targetVersion:9 + user_version=9 断言（后续批次演进不再破坏矩阵） |
| tests/postclose.test.ts | 1 处 TARGET=14 |
| tests/q2-registry.test.ts | 1 处 TARGET=14 演进断言 |

---

## 6. C10 对照（主场景逐条）

| C10 场景 | 期望 | 测试（t10-tracking.test.ts） | 结果 |
|---|---|---|---|
| 3 候选 2 完成 T+1、1 完成 T+5 | 两个分母分别 2 和 1（各期限独立；仅已回填进入各自分母） | 用例 1：eligibleN=3，filledN={t1:2,t5:1}，t5WinRate 分母=1 | ✅ |
| 第 5 个交易日停牌 | T+5 留空（null+missingReason=停牌），不能取第 6 日 | 用例 2：t5Return=null、t5Date=null、t5MissingReason 含"停牌/不顺延"；且不产生第 6 日收益 | ✅ |
| 旧批次不重计 | 新批次后旧批次分母不变 | 用例 3：登记新批次（新 jobType→新 job）后按旧 jobId 查询 eligibleN/filledN 与登记前一致 | ✅ |
| 排除离场和拦截 | 只有 buy 候选进跟踪分母 | 用例 4：exit/blocked 事件后 tracker 行数与分母只含 buy | ✅ |
| 版本引用可追溯 | revisionId/snapshotId 与信号绑定 | 用例 5：行带三引用字段，?revisionId 过滤命中 | ✅ |
| 信封规范 | v2 信封 + 字段齐全 | 用例 6/7：信封断言 + 非法参数 400 | ✅ |

---

## 6.1 破坏矩阵（注入点 = 红转绿实现入口）

| 用例 | 注入点 | 破坏方式 | 预期红 |
|---|---|---|---|
| C10 主场景 | signal-tracker.ts `trackingBatchQuery` 分母聚合段（L711-715） | 分母混杂：filledN 改为全部登记行数（两期限共用单一分母） | filledN.t5=3≠1 |
| 停牌不顺延 | backfillTrackerReturns 市场日定位段（L467-479）改回 closeAfterTradingDays（K 行顺延） | 第 5 根 K 行顺延到第 6 市场日 | t5Date=第 6 日≠null、missingReason 为空 |
| 旧批次不重计 | trackingBatchQuery 过滤段（L663-671）去掉 jobId 过滤 | 全表聚合跨批次污染 | 旧批次分母 3≠2 |
| 排除离场拦截 | registerSignalsFromJobEvents 登记过滤（judgement!=='buy' 不登记）放开 | exit/blocked 行进 tracker | 行数/分母膨胀 |
| 版本引用 | migrations v14 撤列 / 引用写 NULL | 列缺失加载红；过滤 0 行 | 断言红 |
| A10 信封 | index.ts 路由校验段删 400 分支 | 非法参数透传 | 400 断言红 |

（先红逐用例日志：`scratch/evidence/t10-red-case1..7.log` + `t10-red-full.log`；索引 `t10-red-index.md`）

---

## 7. 遗留风险

1. **真实交易日历未接**：缺省日历=剔除周六日近似（节假日不识别）。A 股节假日会造成 T+N 定位偏移（如国庆后 T+1 实际跳 7 天，近似口径仍算 1 个市场日）。已显式标注：`denominatorBasis` 说明 + `closeOnMarketDay` 支持 `calendar` 注入参数，后续接入真实日历（如侧车 calendar 域）无需改调用方。
2. **scan 直登路径 batch_job_id=NULL**：`registerSignalsFromScan`（scan.ts 直登旧路径）无 job 上下文，批次引用为 NULL——语义=「旧批次/直登批次不可按 job 过滤」，与 scan_results.legacy 同口径不虚造。T03-B 事件认领路径（生产主链路）已写真引用。
3. **strategy-board 旧汇总仍 K 行口径并存**：`trackerSummary`/`closeAfterTradingDays` 保留（兼容与对照），A10 新端点是市场日口径。两口径数字并存，前端（T11）应统一消费 A10。
4. **同键跨批次共享行**：signal_tracker 唯一键 (code, signal_date, strategy)，不同 job 对同 code+同日登记共享一行（首插批次引用落值）。批次严格隔离需键含 batch_job_id（本批不动键结构，避免破坏既有唯一性语义；已在 trackingBatchQuery 文档注明）。

---

## 8. 测试与固化证据

| 项 | 数字 | 证据 |
|---|---|---|
| tsc | 0 错 | 本报告（typecheck exit=0） |
| Node 全量 | **509 tests / 504 pass / 0 fail / 5 skip**（基线 502 只增不减；+7 为 t10 新测） | scratch/evidence/t10-green-full-tests.log |
| 先红 | 7/7 用例红（模块无导出）+ 全量文件级红 | t10-red-full.log + t10-red-case1..7.log + t10-red-index.md |
| pytest | **56 保持**（56 passed, 1 warning） | scratch/evidence/t10-pytest.txt |
| Playwright | 隔离库全绿（t10-pw.log） | scratch/evidence/t10-pw.log |
| 生产库零写入 | SHA-256 before=after=`3c943d05d83c9bf89a395f4181517b818100f7f7b56228bcff286dacb307ec64`（uv=13、integrity ok、signal_tracker=0 job=2 signal_event=10726 不变；全程 mode=ro 只读。本批 v14 目标版本只影响隔离/新库，生产库升级由部署侧执行） | t10-prod-before.txt / t10-prod-after.txt |
| 不并行面确认 | 未改 portfolio.ts / observation / quality/ / snapshot/ / scan.ts（git diff 核验） | git status |

## 9. 提交

单 commit：`feat(s1-t10): A10 tracking 分母口径——v14 批次引用/缺因列+市场日回填停牌不顺延+A10 /api/v2/tracking（先红证据 t10-red-*，Node 504/509+pytest 56+Playwright 绿+生产库零写入）`
