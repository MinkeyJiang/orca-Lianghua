# T05-B 失败测试先行（先红）证据索引 · 基线 main@93ca3e7
=====================================================

先红口径：基线 tsc 0 错 / Node 357（352 过 + 5 跳过）；本批新增
tests/t05b-quality.test.ts 15 用例，实现前全部红（模块未建 ERR_MODULE_NOT_FOUND，
fixture/types/证据基建先行入库）。逐用例红输出（npx tsx --test
--test-name-pattern="<case>" tests/t05b-quality.test.ts）：

- t05b-red-full.log：整文件先红汇总（15 用例 15 红 0 绿）
- t05b-red-L1-.log：HTTP 200 但解析失败 → accessible=pass / parseable=fail（防「200 即健康」回归）
- t05b-red-L2-.log：NaN/Infinity/超界 → parseable=fail
- t05b-red-L3-.log：业务约束（low≤open/close≤high、量额非负）违例 → quality=fail
- t05b-red-L4-.log：缺源时间 → fresh=unknown 不虚判
- t05b-red-L5-.log：权限失败（403）不重试（fetch 恰 1 次调用）
- t05b-red-L6-.log：午休/节假日不虚报过期；历不可得=unknown
- t05b-red-C05-1-.log：两包装同上游 → 单源一票，不产生 conflict
- t05b-red-C05-2-.log：两独立源差 1 tick → conflict 落库 + 原值并列 + researchAllowed=false
- t05b-red-C05-2b.log：量额舍入差容差 → 保留原值不冲突
- t05b-red-C05-2c.log：单位不同 → 不可比；复权价对原价 → 拒绝对账
- t05b-red-C05-2d.log：盘中报价 ≤3 秒同会话 / 一跳展示 / >3 秒未对齐
- t05b-red-C05-2e.log：复权归一相对差 >1e-6 → 冲突
- t05b-red-C05-3a.log：三连败 → 冷却 60 秒；单请求试探节流；两轮通过 → 恢复
- t05b-red-C05-3b.log：恢复重验新批次不改旧批次（旧 conflict 行原样）
- t05b-red-A05-API.log：/api/v2/quality 200 降级 / 503 / issues 下钻 / jobs 202

破坏矩阵（注入点 = 红转绿的实现入口，文件:行已回填）：
| 用例 | 注入点 | 破坏方式 |
|---|---|---|
| L1-L4 | src/server/quality/healthEngine.ts:208 runHealthCheck（四级检查） | 200 即健康回归 / NaN 放行 / 约束跳过 / 虚判新鲜 |
| L5 | healthEngine.ts:208 accessible 级（classifyAccessFailure entitlement 分支） | 权限失败进退避重试 |
| L6 | healthEngine.ts:208 fresh 级（checkFresh 日历注入分支） | 休市按超时报 stale |
| C05-1 | reconciliation.ts:178 reconcileDomain family 分组（byFamily Map） | 同族互投信任票→假冲突 |
| C05-2 | reconciliation.ts:178 冲突落库三件套（candidates 全集/tolerance/delta）+ researchAllowed=false | 取均值 / 改旧批次 / researchAllowed 缺席 |
| C05-2b-e | reconciliation.ts:30 RECON_THRESHOLDS 阈值常量表 | 容差归零（正常差全冲突）或放大（真冲突漏报） |
| C05-3 | reconciliation.ts:315 createRecoveryTracker | 三败不冷却 / 单请求试探失效 / 两轮减为一轮 |
| A05 | routes.ts:42 createQualityRouter 信封 | 503 域回 200 / 下钻丢原值 / jobs 返回 200 |
