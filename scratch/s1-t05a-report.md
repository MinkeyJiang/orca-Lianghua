# S1-T05A 报告：来源注册与修订链（存储层）

- 分支：`MinkeyJiang/s1-t05a`（基线 main@93ca3e7，未合并 main、未 push main）
- 日期：2026-12-22
- 状态：**完成**（存储层交付；业务接线不在本批）
- 侧车：零改动（`git diff sidewinder/` 为空；pytest 56 证明）

---

## 1. v11 表结构说明（对照 07「实体与迁移」v10 行治理部分 + 05「来源注册和运行流程」条款 1-3）

`src/server/migrations.ts` 追加 v11 段（`TARGET_SCHEMA_VERSION` 10→11），全部语句在
`runMigrations` 既有事务框架内：中途失败原子回滚、最后推进 `user_version`、重复执行幂等
（CREATE TABLE IF NOT EXISTS + 种子 NOT EXISTS 守卫）。

### 1.1 `source_registry`（★B 按此读）

| 列 | 类型/约束 | 语义（05 条款 1） |
|---|---|---|
| id | INTEGER PK AUTOINCREMENT | |
| provider | TEXT NOT NULL | 源提供方（如 `tencent-tx`/`eastmoney-push2`/`akshare-sidecar`/`tushare`） |
| upstream_family | TEXT NOT NULL | ★源族键：同族只投一票（仲裁归 B，本批落库 family 数据） |
| domain | TEXT NOT NULL | ★域：quote/daily-kline/factor/meta/calendar/limit-pool/anomaly |
| asset_class | TEXT | 资产类别（stock 等） |
| region | TEXT NOT NULL DEFAULT 'CN' | 地区 |
| adapter_version | TEXT NOT NULL | 适配器版本 |
| unit_mapping | TEXT NOT NULL DEFAULT '{}' | JSON：源单位→标准单位（05 条款 3：手/千元/万元显式转换） |
| timezone | TEXT NOT NULL DEFAULT 'Asia/Shanghai' | 交易日按 Asia/Shanghai（05 条款 3） |
| expected_update_at | TEXT | 预期更新时间描述 |
| budget_ms | INTEGER | 该源预算（05 条款 5：交互 4s/后台 25s） |
| entitlement_id | TEXT | 授权登记引用（本批全 NULL） |
| entitlement_status | TEXT NOT NULL DEFAULT 'unknown' CHECK IN (granted/unknown/expired/denied) | 授权状态；本批如实全 unknown（数据不虚造） |
| purpose | TEXT NOT NULL DEFAULT 'explore' CHECK IN (production/explore/candidate) | ★D04/D05 口径：现有源=explore，未授权=t候选 candidate |
| status | TEXT NOT NULL DEFAULT 'active' CHECK IN (active/paused/retired) | 候选源=paused |
| notes | TEXT | 上游归属说明（侧车代理族注释落点） |
| created_at / updated_at | TEXT NOT NULL | |
| UNIQUE(provider, domain, adapter_version) | | 同三元组重复登记拒绝 |
| 索引 | idx_source_registry_family(family, domain)、idx_source_registry_status(status, purpose) | B 仲裁按族/域查询 |

### 1.2 `raw_revision`（原始层，★B 对账用）

| 列 | 类型/约束 | 语义 |
|---|---|---|
| id | INTEGER PK | |
| source_id | INTEGER NOT NULL REFERENCES source_registry(id) | 来源 |
| instrument_id | TEXT NOT NULL | 市场前缀代码（SH600519 等，05 条款 3：保留前导零） |
| domain | TEXT NOT NULL | 域 |
| event_at | TEXT NOT NULL | 事件时间（带偏移 ISO，05 条款 3） |
| published_at | TEXT | 市场可见时间（点时快照血缘） |
| ingested_at | TEXT NOT NULL | 本系统可见时间 |
| response_digest | TEXT | 响应摘要（05 条款 2：按许可留原件或摘要） |
| payload | TEXT NOT NULL | 原值 JSON |
| request_ms | INTEGER | 请求耗时（05 条款 2） |
| license_version | TEXT | 许可版本（05 条款 2） |
| unit_raw | TEXT | 原始单位（分开记录原单位，05 表格行 2） |
| 索引 | idx_raw_revision_source_instrument(source_id, instrument_id, domain, event_at)、idx_raw_revision_event_at(domain, event_at) | 对账查询主路径 |

### 1.3 `clean_revision`（清洗层）

| 列 | 语义 |
|---|---|
| id / raw_id REFERENCES raw_revision(id) | 清洗层与原始层 1:N 关联 |
| transform_version | 转换/清洗版本（05 条款 3：清洗保留原值和转换版本） |
| unit_std | 标准单位（元/股/pct-乘百/小数） |
| payload_std | 标准值 JSON |
| business_checks | 业务约束检查结果 JSON（low≤open≤high、量额非负等，05 条款 3） |
| isolated | 异常隔离标记 0/1（异常入隔离表，05 条款 3） |
| isolation_reason | 隔离原因 |
| 索引 | idx_clean_revision_raw(raw_id)、idx_clean_revision_isolated(isolated) |

### 1.4 `conflict`（冲突候选组，★B 写 / A05 读）

| 列 | 语义 |
|---|---|
| id / domain / instrument_id / event_at | 冲突键（★B 契约） |
| candidates | ★JSON：[{sourceId, family, value, unit, eventAt}]（两侧值/单位/源族/时间，05 仲裁条款） |
| tolerance | 所用容差规则（05 容差表：严格相等/半单位/1 元阈值等） |
| delta | 差值 |
| status | open/resolved/waived |
| resolution | 仲裁记录 JSON（处置人/依据/时间/替代版本，05：冲突记录至少含…） |
| created_at / resolved_at | |
| 索引 | idx_conflict_open(status, domain, instrument_id, event_at) |

### 1.5 `source_check_log`（★B 四级健康写这里；本批只建表）

| 列 | 语义 |
|---|---|
| id / source_id REFERENCES source_registry(id) / checked_at | |
| check_type | CHECK IN (accessible/parseable/fresh/quality)（05 条款 2 四级） |
| result | CHECK IN (pass/fail/unknown)（不能以 HTTP 200 代替后三级） |
| detail / latency_ms | |
| 索引 | idx_source_check_log_source(source_id, checked_at DESC) |

### 1.6 07 v10 行逐条对照

| 07 v10 行要求 | 落点 |
|---|---|
| source_registry 1:N raw_revision | raw_revision.source_id FK |
| clean_revision 关联 raw 和 transform | raw_id FK + transform_version |
| conflict 存候选组 | candidates JSON 候选组 |
| snapshot 与 clean_revision 经 snapshot_item 多对多 | **不在本批**：v10 行治理部分以 T05 存储层优先，snapshot_item 属 T06/S1 后续批次（遗留风险 §7） |
| tracking_v2 唯一(signalId,horizon,method) | S0 已有 signal_tracker UNIQUE(code, signal_date, strategy)；v2 演进不在本批 |
| observation/preferences/valuation/risk_revision | 不在本批（07 后续行） |

---

## 2. 源族识别表（本批核心交付）

依据 05 条款 1 原文：「stock-api 腾讯日线与侧车腾讯因子可能同源」「东财快照和包装后的东财结果
也不应互投信任票」「未知上游分为未证明独立的一组」。

| # | provider | domain | upstream_family | 上游真实归属 | 同源疑点说明（notes 落库内容摘要） | purpose/status |
|---|---|---|---|---|---|---|
| 1 | tencent-tx | daily-kline | `tencent` | 腾讯行情（stock-api 直连） | stock-api 腾讯日线；**与侧车腾讯因子可能同源**（05 条款 1 原文点名） | explore/active |
| 2 | tencent-tx | factor | `tencent` | 腾讯行情（经 akshare 侧车推导） | 侧车腾讯因子；与 stock-api 腾讯日线**同源**——两行显式同族，仲裁只投一票 | explore/active |
| 3 | eastmoney-push2 | quote | `eastmoney` | 东方财富 push2 | 东财 push2 快照；与包装后的东财结果**同源不互投信任票**（05 条款 1） | explore/active |
| 4 | eastmoney-push2 | limit-pool | `eastmoney` | 东方财富 push2 | 东财涨停池；与东财快照同源 | explore/active |
| 5 | akshare-sidecar | calendar | `akshare-proxy` | **代理**：上游仍是 tencent/eastmoney（akshare 封装） | 代理源：未证明独立，不投独立信任票（「未知上游=未证明独立的一组」） | explore/active |
| 6 | akshare-sidecar | meta | `akshare-proxy` | 同上 | 同上 | explore/active |
| 7 | tushare | daily-kline/factor/meta | `tushare` | tushare（未授权） | D04：未授权不接，仅登记候选；实际取数仍走现有链路 | candidate/paused |
| 8 | investoday | quote/meta | `investoday` | investoday（未授权） | 同上（公告/研报域后按授权另登记） | candidate/paused |
| 9 | ifind | limit-pool | `ifind` | iFinD（未授权） | 同上（盘后急查域） | candidate/paused |

- 族票语义（B 实现）：`tencent` 两登记行=1 票；`eastmoney` 两行=1 票；`akshare-proxy`=0 独立票
  （未证明独立，按单源/冲突并列处理，05 健康表「未知独立性按单源」）。
- 现有腾讯单源按「单源仅探索」如实标注（PM 已确认口径②）：purpose=explore，无 production 行；
  权威单源白名单后续另行决策（不在本批建）。
- entitlement_status 全部='unknown'：授权核查未做，不虚造（红线：数据不虚造）。

---

## 3. 种子登记清单（v11 迁移内 seed，幂等）

12 行（6 explore + 6 candidate），与 v4/v8/v9 legacy 导入同风格：`INSERT` 前
`SELECT 1 … WHERE provider=? AND domain=? AND adapter_version=?` 守卫，崩溃重试不重复。
迁移时间戳进 created_at/updated_at（迁移事实时间）。

清单见 §2 表格 1-9 行展开后的 12 条登记行（tencent 2、eastmoney 2、akshare-sidecar 2、
tushare 3、investoday 2、ifind 1）。

---

## 4. 先行红证据（先红后绿，逐用例）

- 红索引：`scratch/evidence/t05a-red-index.md`（破坏矩阵：用例→注入点→断言内容）
- 红日志：`scratch/evidence/t05a-red-v11-full.log`（8 用例 7 红 1 绿——绿者为「旧表结构零变化」
  基线行为，非新断言；红因 `TARGET_SCHEMA_VERSION 10!==11` 与 `no such table: source_registry`）
- 绿日志：`scratch/evidence/t05a-green-full.log`（全量 365=360+0+5，8/8 v11 用例绿）

## 5. 迁移演练证据（四段校验 + 防呆守卫）

- 脚本：`scripts/migration-v11-rollback.ts`（沿 T03-D 模式，v11 增强：外部副本模式同走
  `assertIsolatedPath` 双保险守卫——拒绝仓库 data/ 布局与已知生产路径）
- 演练（隔离库）：`scratch/evidence/t05a-rollback-drill.log` + `t05a-rollback-drill.json`
  - 段1 备份健康：backupUserVersion10 / IntegrityOk / NoFkViolations = true
  - 段2 迁移零改：oldSchemaEqual / oldCountsEqual / oldContentEqual（既有 15 表逐表）= true
  - 段3 还原重放：replaySchemaEqual / replayContentEqual = true
  - 段4 增量重放：incrementalSchemaEqual / incrementalContentEqual = true（v10 中点 → v11）
  - RESULT=PASS（17/17 checks）
- 生产库防呆守卫复验（同日志）：`data/` 布局路径拒绝 ✓、生产绝对路径拒绝 ✓、同文件拒绝 ✓
- 另验证：生产库一致副本（VACUUM INTO，只读）经外部副本模式 v10→v11 迁移 RESULT=PASS
  （既有数据零丢失；该验证只在 /tmp 副本上做，生产库未动）

## 6. 自测与证据（与 S0 同标准）

| 项 | 基线 | 本批 | 证据 |
|---|---|---|---|
| tsc | 0 错 | **0 错** | `pnpm typecheck` exit 0 |
| Node 全量 | 357=352+0+5 | **365=360+0+5**（新增 v11 8 用例；只增不减 ✓） | t05a-green-full.log |
| pytest（sidecar） | 56 | **56 passed**（侧车零改动证明 ✓） | t05a-pytest.log |
| Playwright（隔离库） | ALL PASS | **ALL CHECKS PASSED ✓**（隔离库 DB_DIR tmpdir） | t05a-playwright.log |
| 生产库零写入 | SHA-256 3c943d05…ec64 | 前：`t05a-prod-before.txt`（uv=10，SHA 一致）；后：`t05a-prod-after.txt` | 前后文件入 git |
| 先红证据 | — | 7 红 1 绿（1 基线绿） | t05a-red-index.md + t05a-red-v11-full.log |
| 回退演练 | — | 四段 PASS + 守卫 PASS | t05a-rollback-drill.log/.json |

### 测试基线变更说明（只增不减的边界内）

v11 使 `TARGET_SCHEMA_VERSION` 10→11，4 个旧测试文件中 5 处硬编码版本号断言随版本演进
更新（等值断言 10→TARGET_SCHEMA_VERSION/11），断言数量未减少：
- tests/migration-v9.test.ts（2 处）、tests/migration-v9-fixtures.test.ts（2 处 + 补 import）
- tests/postclose.test.ts（1 处）、tests/q2-registry.test.ts（1 处）
其余 25 个测试文件零改动。

## 7. 遗留风险与移交（★B worker 契约点清单）

### ★B worker 依赖的表/字段名清单（不得改名，供主管转 B 核对）

| 契约点 | 表.字段 | 说明 |
|---|---|---|
| ★1 | source_registry.provider / upstream_family / domain | B 读注册表按此三键；family 用于族票 |
| ★2 | source_registry.purpose | explore/candidate 口径（D04/D05）；B 判定研究资格 |
| ★3 | raw_revision.source_id / instrument_id / domain / event_at | B 对账去重键（05 条款 4） |
| ★4 | conflict.candidates JSON 结构 | `[{sourceId, family, value, unit, eventAt}]`（05 仲裁记录要求字段） |
| ★5 | conflict.status | open/resolved/waived |
| ★6 | source_check_log.source_id / check_type / result | B 四级健康写入（accessible/parseable/fresh/quality × pass/fail/unknown） |
| ★7 | clean_revision.isolated / isolation_reason | B 质量检查异常隔离落点 |

### 遗留风险

1. **snapshot_item 未建**：07 v10 行「snapshot 与 clean_revision 经 snapshot_item 多对多」
   属快照域（T06/后续批次），本批任务书未含；B 的 A05 流程如需快照关联需后续批次建表。
2. **budget_ms 为静态登记值**：侧车 25s 与 Node 4/20s 预算不一致（01 E09 H04）需 B 在
   运行层核实统一；登记值只作初始参考。
3. **授权字段全 unknown**：D04 逐源授权核查（tushare/investoday/ifind 的嵌入/缓存/历史授权）
   未做也不得由存储层虚造；任一必要权限确认前该用途保持关闭（05 条款：必要权限未知=关闭）。
4. **v11 迁移含 12 行种子写入**：生产库升级时种子行是新写入（幂等守卫已保证不重复）；
   部署时应安排在服务停写窗口（07：上线前停新写、备份、副本验证）。
5. **anomaly 域未登记**：域枚举含 anomaly 但现链路无异动独立源，未建空行（不虚造来源）；
   后续接入时补登记。

## 8. 红线自查

- ✅ 只做 T05-A 存储层（scan.ts/index.ts/advice.ts/侧车零改动）
- ✅ 不接新数据源（tushare/investoday/ifind 仅登记 candidate/paused）
- ✅ 不动生产库（只读核验；SHA-256 前后一致；演练全在 os.tmpdir()）
- ✅ 不合并 main、不 push main
- ✅ 数据不虚造（entitlement 全 unknown；单源如实 explore）
- ✅ 测试只增不减（357→365）
