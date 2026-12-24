# T06-B 失败测试先行（先红）证据索引 · 基线 main@4ab71af
=====================================================

先红口径：基线 tsc 0 错 / Node 424（419 过 + 5 跳过）/ pytest 56 / 生产库 uv=12。
本批新增 tests/t06b-events.test.ts（9 用例）+ tests/t06b-breakmatrix.test.ts（8 用例），
实现（src/server/snapshot/events.ts + adjustFreeze.ts）未建前全部红
（ERR_MODULE_NOT_FOUND，见 t06b-red-full.log：模块解析失败 1 文件级红，
逐用例红输出以 --test-name-pattern 分捕，与 T05-B 同模式）。

## 先红证据（scratch/evidence/）

- t06b-red-full.log：整文件先红汇总（模块未建 ERR_MODULE_NOT_FOUND）
- t06b-red-E1a.log：confirmed 事件 → 跨事件复权研究放行
- t06b-red-E1b.log：pending 事件 → 422 阻断 + 原价放行
- t06b-red-E1c.log：suspected 同阻断语义 + 枚举锁定
- t06b-red-E2a.log：缺因子 → 原价可看 + 422 UNAVAILABLE_AT_TIME（reason 指向区间）
- t06b-red-E2b.log：因子齐备放行
- t06b-red-E3a.log：100×10 → 1:2 → 200×5 市值守恒 1,000 元（事件账驱动 applyAdjust）
- t06b-red-E3b.log：错比 1:3 → 双断言暴露
- t06b-red-E4a.log：晚披露修订 → 旧快照 digest 不变
- t06b-red-E4b.log：同输入幂等同 snapshotId 同 digest
- t06b-red-bm.log / t06b-green-bm.log：破坏矩阵 8 用例（红期与绿期对照；红期=同文件级 ERR_MODULE_NOT_FOUND，见 t06b-red-full.log 事件说明）

## 破坏矩阵（注入点 = 红转绿的实现入口，文件:行已回填）

| 用例 | 注入点 | 破坏方式 |
|---|---|---|
| E1b/E1c、BM-1 | src/server/snapshot/events.ts:193 gateCrossEventResearch（confidence !== 'confirmed' 过滤 + covers 区间判定） | pending/suspected 放行（疑点不阻断）/ 区间判定放宽（研究区间错包事件） |
| E1a | events.ts:193 gateCrossEventResearch 放行分支 | confirmed 也被阻断（研究冻结过扩） |
| BM-2 | events.ts:118 registerEvent（source_raw_id/source_provider 证据校验 + raw_revision 存在性） | 无证据也入账 → 虚造事件；引用不存在修订 → 虚造来源 |
| BM-3 | events.ts:108 registerEvent 时刻序校验（ingested ≥ published） | 时刻倒挂放行 → 可见性语义破坏（05 条款） |
| E2a/E2b、BM-4 | events.ts:299 gateAdjustResearch（疑点先判 → checkFactorCoverage → UNAVAILABLE_AT_TIME 分支） | 缺因子静默放行 / code 错置 / reason 不指区间 / 原价闸门误伤 |
| E4a、BM-5 | src/server/snapshot/adjustFreeze.ts:206 freezeAdjustSnapshot（visibleAt：max(published,ingested)≤decisionAt） | 晚披露修订进旧快照 → C06-1 失败 |
| E4b、BM-6 | adjustFreeze.ts:214 freezeAdjustSnapshot（snapshot_id 幂等复用分支） | 同输入重复建 / 复建时 UPDATE 旧快照（C06-1 不可变破坏） |
| E3a、BM-7 | adjustFreeze.ts:60 deriveFactorsFromEvents（splitRatio→倍数累乘） | 因子取倒（post/pre→pre/post）/ 事件日边界 off-by-one / 多事件漏乘 |
| E3a、BM-8 | adjustFreeze.ts:118 verifySplitNav（市值守恒 + 倍数 vs 行情跳变双断言） | 删错比断言（只查守恒）→ 事件账错比漏报（300×(10/3)=1000 恰好自补偿的暴露面） |
| E3b、BM-8 | adjustFreeze.ts:112 verifySplitNav + adjustedRowsFromEvents 喂 applyAdjust | 错比因子喂算法 → hf 序列不连续（10→15）暴露 |
| 枚举锁定 | events.ts:39 EVENT_TYPES / CONFIDENCES 常量 | 枚举漂移（新增未核事件类型静默放行） |

## 红转绿

- 实现入口：src/server/snapshot/events.ts（登记+闸门）/ src/server/snapshot/adjustFreeze.ts（因子导出+净值验证+冻结）
- 绿证据：t06b-green-*.log（逐用例）+ t06b-green-full.log（全量 450=424 基线+26 新增，445 过+5 跳过 0 红）
