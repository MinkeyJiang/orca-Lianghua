# S1-T05-C 报告：预算/缓存/恢复接线（既有取数文件接健康层）

> 分支 `feat/s1-t05c`（基 f2b3986 = integration/s1-t05@t05-wave1-integrated）。
> 依据：05「来源注册和运行流程」4-6 条 +「多源对账与仲裁」恢复段；07 A05；E09；T05-A/B 报告。

## 1. 接线点清单（文件:行为）

| # | 文件 | 接线点（行为） | 对外语封 |
| --- | --- | --- | --- |
| 1 | `src/server/gateway/sourceGateway.ts`（新增） | source-gated 网关：G1 资格门禁（读 source_registry，无登记/denied/expired/非 active → fail-closed 不打源）→ G2 预算（budget_ms 注入 execWithTimeout）→ G3 重试（网关唯一负责人，退避 1s/3s±20% 抖动最多 2 次；entitlement/quota/预算耗尽不重试）→ G4 熔断/恢复（B RecoveryTracker 语义：3 败→cooldown 60s→单请求试探→2 轮质量通过→active；熔断期不打源）→ G5 缓存键 provider\|domain\|instrumentId\|asOf\|adjust\|schema\|entitlement + single-flight + 修订链（unchanged 只更 last_checked_at；superseded 标记前版禁覆盖）→ G6 超预算/失败先返回已标注缓存（memCache → raw_revision DB 回退，cache:hit-degraded） | `{ok,degraded,reason,…}` 永不抛出 |
| 2 | `src/server/akshare.ts` | 4 个 HTTP 客户端（fetchFactor→tencent-tx/factor、fetchStockMeta→akshare-sidecar/meta、fetchTradeDates→akshare-sidecar/calendar、fetchSpot→akshare-sidecar/meta）经网关取数：门禁先于任何网络调用；retries:0（交互面首试即降契约保持）；网关 reason 原样透传；DB 未开（早期单测）回退直连行为兼容 | 各客户端 `{ok,degraded,reason}` 形状不变；503+reason 契约保持（网关把上游信封 reason 透传） |
| 3 | `src/server/quotes.ts` | getQuotes 批量调用前过网关门禁（eastmoney-push2/quote，预算 4000 交互面；retries:0）；门禁拒绝/熔断 → 全部进 `failed`，不打源不虚构 | `{quotes, failed}` 形状不变 |
| 4 | `src/server/spot.ts` | 快照成功 → 网关 recordQualityPass；降级 → recordQualityFail（B 恢复链路：probing 两轮连续通过→active）；30s 进程缓存、降级不缓存、空快照不喂异动流等既有语义不动 | SpotRankResult 形状不变（降级路径仍 ok:false+reason） |
| 5 | `src/server/klines.ts` | syncKlines 取数经网关（tencent-tx/daily-kline，预算 20000；retries:0）；显式注入 fetchKlines 替身优先（旧测试不受影响）；门禁失败→502 降级；成功/失败补记 source_check_log quality pass/fail（B 引擎同表，只加日志行）；「有额才写」amount 语义原样保留 | KlineSyncResult 形状不变 |
| 6 | `src/server/anomaly.ts` | ingestSpotSnapshot 补网关守卫：熔断冷却期（cooldown）不喂新 tick（避免用旧基线差值制造虚假异动）；网关不可用放行（行为兼容） | ingest 返回形状不变（空数组=不喂） |
| 7 | `src/server/scan.ts` | ①runScan 读 meta 域可达性（domainAvailability：熔断/门禁 → 缺域）；缺域但表内有存量 → 每策略补 blocked 事件 + failed 计数（commitJobEvents 自动终态 partial，缺域不静默成功）；缺域且 universe 空 → job 标注 partial 后上抛 DOMAIN_MISSING(503)；②refreshTradeCalendar 默认 fetcher 仍走 akshare 客户端（已过网关），日历缺失拒绝调度走既有 CALENDAR_UNKNOWN | RunScanSummary/job 状态机不新增表；15:30 候选检查点、非交易日不触发语义保持（W5 锁定） |
| 8 | `src/server/quant/sidecarTimeouts.ts` | E09 对齐：SIDECAR_TIMEOUT_MS 4000→25000、THEME_MAP_TIMEOUT_MS 20000→25000、BY_API 五键 4000→25000、klinesSync 25000（≥腾讯登记 20000，不先于上游截断） | 常量口径更新，函数签名不变 |
| 9 | `src/server/migrations.ts` | TARGET_SCHEMA_VERSION 11→**12**：v12 只给 raw_revision 加 `superseded_at`/`last_checked_at` 两可空列（修订链记账；幂等加列，不新增表——任务书「不新增表」红线遵守，理由：修订链禁覆盖/检查时间需要行级标记位，v11 表上增量列是唯一不破 v11 结构审计的方式） | 旧表结构零变化（migration-v11 结构审计通过） |
| 10 | `src/server/db.ts` | closeDb 时动态通知网关丢弃共享实例（防旧连接悬挂；动态 import 避免循环依赖） | 无对外变化 |

## 2. 预算对齐实测结果（E09）

| 项 | 值 | 依据 |
| --- | --- | --- |
| 侧车上游超时（对齐基准） | **AK_TIMEOUT=25.0s**，AK_RETRIES=1（首试+1 重试，0.5s sleep），单锁逐上游调用 | `sidewinder/akshare-sidecar/app.py:38`（只读核实，侧车零改动；W1b 锁定） |
| Node 侧旧值（不一致实证） | 默认 4s、themeMap 20s、spot 2s → Node 先超时=截断侧车仍在跑的上游调用（重试堆积根因） | 改动前 sidecarTimeouts.ts（git diff 可溯） |
| Node 侧新值 | **全部 25000ms**（SIDECAR_TIMEOUT_MS / THEME_MAP_TIMEOUT_MS / BY_API 六键），Node 等待上限 ≥ 侧车预算，不互相截断 | W1/W6 断言逐接口 ≥25000 |
| 登记值 vs HTTP 等待上限的关系 | 源总预算仍由 `source_registry.budget_ms` 承载（东财 quote 4000=交互面、腾讯 daily-kline 20000、侧车域 25000=后台慢域）；网关按登记值编排（deadlineExecWithTimeout 把 budget_ms 变成等待上限）；sidecarTimeouts 25000 是「侧车 HTTP 等待上限」=与侧车单上游预算对齐的最小值，两者分层不冲突：等待上限 ≥ 登记预算时以登记预算先到为准 | G2（登记值注入执行器）+ W1/W6 |
| spot 2s 交互预算决策 | SPOT_TIMEOUT_MS 保持 2000（客户端 HTTP 等待），但网关门禁/熔断/预算仍生效（登记域 akshare-sidecar/meta 25000 为后台预算；交互面 retries:0 首试即降）。理由：批3a 已把 spot 收紧到 2s 并有 503+reason 行为锁（risk-rules.test.ts），打破该锁属 T05-C 范围外；快照域总预算由网关承载，语义分层记录于此 | 报告遗留风险 §5 |

## 3. 缓存键规范说明（05 条款 4）

- **键**：`provider|domain|instrumentId|asOf|adjust|schemaVersion|entitlement`（`cacheKeyFor`，顺序固定、空值显式 `-`）。asOf 隔离历史时点、adjust 隔离复权口径、schema 隔离协议版本、entitlement 隔离授权范围（fetchCached 落键时以登记行 entitlement_status 补齐）——同参同键、异参异键（G5 断言逐要素不等）。
- **single-flight**：同键并发合并为一次打源（akshare 因子单飞模式推广为通用；G5b：5 并发 1 次调用）。
- **修订链（禁覆盖）**：成功结果落 raw_revision——内容相同（稳定 JSON 摘要，键序无关）→ `unchanged` 只更新 `last_checked_at`；不同 → 追加新修订行并把前版 `superseded_at` 标记（前版行保留，绝不 UPDATE/DELETE 旧批次）（G5c）。v12 仅为该语义加两列。
- **标注降级缓存**：超预算/熔断/上游失败 → memCache → raw_revision 最近未替换行，返回 `cache:"hit-degraded"`+`degraded:true`+失败 reason（缓存过期显式标注，不虚造；无缓存则 ok:false 原降级）（G6/G6b/C05-1/C05-2）。

## 4. C05 关联回归对照（注入缺依赖）

| 注入 | 缓存标注降级 | 熔断 | 恢复后重验 | 用例 |
| --- | --- | --- | --- | --- |
| 503（依赖挂） | ✔ hit-degraded 返回上次成功内容+上游 reason；旧修订行不覆盖 | 503 为 network 类可重试（3 次后失败喂状态机） | — | C05-1 |
| 超预算（budget=10ms，exec 拖 200ms） | ✔ 立即返回缓存，不挂起调用方（<5s 断言）；无缓存键 ok:false 不虚造 | BudgetExceeded 不重试（预算不双花） | — | C05-2 |
| 403 权限失败 | ✔ 有缓存→标注降级返回缓存（不打源不放行新数据）；accessFailureKind=entitlement 透传 | 403 不重试（1 次调用） | — | C05-3 |
| 网络错误×3 | 熔断期不打源直接降级（reason 含「熔断冷却期」） | ✔ 3 连败→cooldown；熔断期调用计数不增 | 冷却期满 tryProbe→试探成功→recordProbeResult→两轮 recordQualityPass→active；恢复后新批次落修订 | C05-3/C05-4 |
| 同参并发 | single-flight 合并（1 次打源） | — | — | G5b/C05-5 |

## 5. 关联回归与遗留风险

**回归对照（全部绿，只增不减）**：
- Node 全量 405 = 400 pass + 0 fail + 5 skip（基线 380；净增 25 = 网关 13 + 接线 7 + C05 5）。
- 版本演进锁就地更新 4 处（q2-registry/migration-v9/migration-v11/postclose 的 TARGET_SCHEMA_VERSION 11→12）与超时常量锁 1 处（N3：20s/4s→25000，断言数不减），演进理由随断言 message 留痕。
- 客户端 reason 演进 1 处：httpFetchFactor 503 由客户端自拼「侧车响应 503」改为上游信封 reason 透传（与 spot 503+reason 契约对齐；信封形状不变）。
- pytest 56 passed（侧车零改动）；Playwright 隔离库全绿；tsc 0 错。
- 生产库零写入：SHA-256 `3c943d05…07ec64`、user_version=10、表行数 before/after 一致；v12 列未落生产库（生产迁移属部署操作，本批不动生产库）。

**遗留风险**：
1. **deadlineExecWithTimeout 与底层 AbortSignal 的关系**：网关预算执行器在登记预算到点后放弃等待（Promise.race），底层连接由各客户端既有 `AbortSignal.timeout` 收口；侧车域两者同为 25s，语义一致。若未来把登记预算调小于客户端等待上限，会出现「网关先返回、连接后到」的悬挂窗口（当前登记值不存在该窗口）。
2. **quotes 门禁的粒度**：批量行情先过 eastmoney-push2/quote 门禁（整批 gate），门禁拒绝时整批进 failed；stock-api 的腾讯/新浪自动兜底不逐域登记（登记粒度=源×域，包装源族已在 v11 notes 说明同源关系）。
3. **anomaly 守卫的窗口**：cooldown 期不喂新 tick，但 cooldown 前最后一 tick 基线可能已陈旧；恢复后首个喂入若超 5 分钟窗口天然不判（detectAnomalies 窗口语义），无虚假异动窗口。
4. **scan 缺域 partial 的判定深度**：以 meta 域熔断/门禁为信号；日历域缺失走既有 CALENDAR_UNKNOWN 拒绝调度路径。侧车 200 但空日历仍按既有「降级回退周一~五」语义（改动它会破坏既有锁定测试，属 B/后续批口径）。
5. **v12 未落生产库**：生产库 user_version 仍为 10（连 v11 也未部署）；网关在生产首跑前需完成 v11+v12 迁移（部署批操作，本批只读核验）。
6. **single-flight 内存缓存无 TTL**：memCache 仅作降级返回源（TTL 语义由修订链 last_checked_at 承载，页面侧 30s 控频不变）；长生命周期进程下缓存条目随修订链增长有界（每键 1 条）。
