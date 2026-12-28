# S2-T08 交付报告（验证框架）

- 分支：`feat/s2-t08` @ `9991759`（worktree `/Users/minkey/orca/workspaces/orca-Lianghua/t08-framework`）
- 日期：2026-12-25
- 状态：框架+合成验证全部交付；真实 W3 三跑未开始（等待 14/14 数据门后 PM 复检放行的下一道门）

## 1. 交付物与提交

| commit | 内容 |
|---|---|
| `0eb6f7c` | v17 迁移（protocol/validation/protocol_freeze_guard 三表+七触发器；先红 10→绿 11；PM 强化三连破坏测试） |
| `d0246ff` | A08 validation 框架 WIP 快照（protocol.ts/validation.ts/routes.ts+挂载；20/20 绿） |
| `1ee3996` | W2.6 fixture 回归锁 5/5 绿 + 先红/破坏矩阵日志 |
| `afcc6de` | 对照组 observational 三硬检查 5/5 绿 + 先红/破坏矩阵日志 |
| `9991759` | v17 回退脚本 drill PASS + 全量验证证据（tsc/Node/pytest/Playwright/生产库 SHA） |

## 2. 全量验证数字（本 worktree，全隔离）

- `npx tsc --noEmit`：**0 错误**（[t08-tsc-final.log](t08-tsc-final.log)）
- `npx tsx --test "tests/**/*.test.ts"`：**676 tests / 671 pass / 0 fail / 5 skip**（基线 635 只增不减，本次净增 41）（[t08-full-tests.log](t08-full-tests.log)）
- pytest（sidewinder/akshare-sidecar，本 worktree 自建隔离 .venv，未触碰任何外部目录）：**56 passed** 与基线一致（[t08-pytest.log](t08-pytest.log)）
- `pnpm verify:playwright`：**ALL CHECKS PASSED ✓**（[t08-playwright.log](t08-playwright.log)）
- `npx tsx scripts/migration-v17-rollback.ts --drill`：**PASS**（29 项 checks 全真；四段：备份/迁移/还原重放/增量重放）（[t08-rollback-drill.log](t08-rollback-drill.log)、[migration-v17-rollback-evidence.json](../../scratch/migration-v17-rollback-evidence.json)）

## 3. 协调员待核对用例名索引

### W2.6 fixture 回归锁（tests/w26-fixture-lock.test.ts，5/5 绿）
- **fixture hash 断言**：`T08-FIX-0`（sha256=3c83bbeffad0b1ff1f5584d8bb3e657aa59b761acecaf8b9347702281d65934c 逐字一致）+ `T08-FIX-0b`（坐标 main@065f074 可达、tests/ 无副本、只读唯一路径 docs/quant/fixtures/w2.6-runs.json）
- 快照指纹锁：`T08-FIX-1`；十组同快照复跑 Δ=0.00pp：`T08-FIX-2`；结构锁：`T08-FIX-3`
- 先红/破坏：[t08-red-control.log](t08-red-control.log)（历史）、M-FIX 破坏矩阵 [t08-break-fixture.log](t08-break-fixture.log)（变异副本→hash 先验红，真文件零触碰）；绿日志 [t08-w26-fixture-green.log](t08-w26-fixture-green.log)

### protocol 冻结三连直接 SQL（tests/migration-v17.test.ts）
- `破坏 V17-①`（UPDATE→ABORT）、`破坏 V17-②`（DELETE→ABORT）、`破坏 V17-③`（DROP protocol_no_delete→DELETE 成功→哨兵守卫拒重插同 id/新 id；哨兵行 DELETE/UPDATE 拒）、`破坏 V17-③B`（DROP 守卫→重插同 version_tag→UNIQUE 索引拒）、`破坏 V17-④`（validation UPDATE/DELETE 拒）
- 先红：[t08-red-migration-v17.log](t08-red-migration-v17.log)（10/10 失败）

### A08 验证框架（tests/validation-api.test.ts，20/20 绿）
- **protocolId 字面值**：`A08-P1`（5 变体精确比对，不另造版本号/不模糊匹配）
- **universe schema**：`A08-U1`（14 只/11 桶结构；计数口径不硬编码清单）
- **fail-closed**：`A08-F1`（文件缺失 UNIVERSE_FILE_MISSING）~`A08-F5`
- **三提交 digest 一致**：`A08-V5`（C08-1 canonical）；**回放篡改**：`A08-V6`（500）；**append-only 直接 SQL**：`A08-V8`
- 先红：[t08-red-validation-api.log](t08-red-validation-api.log)、[t08-red-validation-api-v2.log](t08-red-validation-api-v2.log)；绿：[t08-green-validation-api.log](t08-green-validation-api.log)

### 对照组 observational 三硬检查（tests/control-group.test.ts，5/5 绿）
- `T08-CTRL-1`：(a) 卖出笔数 N55 ≤ MA20；DD/收益只登记
- `T08-CTRL-2`：(b) 同一买点配对逐回合离场日 N55 ≥ MA20（≥3 对可比）
- `T08-CTRL-3`：§8.2 门控坑——N55 离场必落 idx≥54（门控=max(20,55)=55 根后）+回落段必离场
- `T08-CTRL-4`：(c) 量能开启 buyDates ⊆ 关闭（非空洞真子集）
- `T08-CTRL-5`：零 validation/protocol 写入（observational 不进回归锁）
- 先红：[t08-red-control.log](t08-red-control.log)（CTRL-2/3 红 3 绿）；绿：[t08-green-control.log](t08-green-control.log)；破坏矩阵：[t08-break-control-a.log](t08-break-control-a.log)（门控错写→CTRL-3 红）、[t08-break-control-b.log](t08-break-control-b.log)（通道窗 10 根→CTRL-2 红）
- 实现：src/server/validation/control.ts（backtest.ts/execution 零改动；共用 createSignalEvaluator 买入判定面）

### v17 回退 drill（scripts/migration-v17-rollback.ts）
- 四段全过 + 冻结五探针（UPDATE protocol/DELETE protocol/哨兵 DELETE/validation UPDATE/DELETE 全 ABORT）+ 重插双探针（哨兵守卫拒+UNIQUE 兜底拒，均 BLOCKED）
- 防呆：data/ 布局与已知生产绝对路径拒绝（沿 v16 assertIsolatedPath）；drill 全程 os.tmpdir()

## 4. 生产库零写入证明

- QA 基线（隔离令时点）：dashboard.db=`a3f24a3bc7ba01e371fbd7df23f506211f6e4ff82a2ce92969fa83d0421d61cd`（uv=17）、crinoid.db=`e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`
- 交付时点只读 shasum 复核：**逐字一致**（[t08-prod-sha-now.txt](t08-prod-sha-now.txt)）
- 边界事件注记：uv 16→17 推进发生在隔离令之前（openDb 启动路径，已被 PM/主管记录处置）；隔离令之后本 worker 零触碰——全部测试 :memory:/tmpdir/隔离 venv，无任何迁移/写入/HTTP 增量同步，未运行 /api/klines/:code 路径，未动生产服务与 :3456。

## 5. 冻结坐标引用（本批次全部产物统一口径）

- universe：`w3/w3-universe@71a5f6f`，SHA-256 `47a28d591f82eda1953002985e87e6b9c5ac85feca46261b95e72731cbb8118e`（仅 git show 只读参考；未 checkout/merge/拷贝）
- fixture：`main@065f074`，SHA-256 `3c83bbeffad0b1ff1f5584d8bb3e657aa59b761acecaf8b9347702281d65934c`（只读唯一路径）
- protocolId 字面值：`w3-research-protocol-v1.0`
- 协议文档：`MinkeyJiang/w3-research-protocol@d3550ea`

## 6. 遗留风险

1. **真实 W3 三跑未开始**：需 PM 复检后的下一道门放行；数据门 14/14 PASS（feat/t08-w3-datagate@f028be9）已满足数据前提，消费路径将走 `data.klines(code,{count,adjust:'qfq'})` 契约并先断言无 2026-12-17 之后行。
2. **N55/量能为框架侧变体**（src/server/validation/control.ts），主口径引擎 backtest.ts 零改动；若后续要求引擎内实现需另行排期（T07 交付物禁改边界不变）。
3. **universe 文件未合 main**：docs/quant/w3-universe.json 在 feat/s2-t08 工作区不存在（fail-closed 预期）；框架面已按 71a5f6f 冻结接口实现，文件合 main 后直接消费。
4. **回退脚本 drill 面**：已验证隔离库四段+探针；对生产库的实际回退操作不属本任务边界（且 PM 已明确取消部署门之前不接受 schema 变更扩大）。
5. pytest .venv 为本 worktree 自建（主工作区 .venv 非本任务资产未触碰）；删除即可无痕。

*全部测试/夹具数据标 synthetic/framework-only；不含任何 W3 可用/达标/S3 资格结论。*
