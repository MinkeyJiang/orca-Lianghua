# 量化团队统一数据契约 contract-v1

> 状态：**定稿执行版**（PM 与首席官五条口径，2026-12-17）。平台（volute Node 服务）是量化策略团队的唯一供数方。
> 适用范围：`src/server/quant/data.ts` SDK（A 形态：进程内 import）与后续 B 形态 HTTP 面共用本文档的字段与语义。

---

## 0. 版本化规则

1. 本契约自 `contract-v1` 起步；`contractVersion` 字段随 SDK `data.version` 常量导出。
2. **字段只增不改名**：既有字段名与语义一经发布不可变更；新增字段必须可选（消费方缺省兼容）。
3. **破坏性变更**（改名、删除、类型/语义变化）必须走 deprecation 周期：
   - 先以 `contract-v(N+1)` 发布新契约，旧字段标记 deprecated 并保留至少一个季度交付周期；
   - 期间双写（新旧字段同值），公告后下一批次才允许移除旧字段；
   - 契约测试（`tests/quant-contract.test.ts`）用字段快照锁强制"只增不减"，破坏快照的改动必须先改契约文档再改测试。
4. 单位约定（全部字段遵守）：价格/金额=元（人民币，未复权原价口径除非字段名注明）；数量=股；百分比字段=已乘 100 的百分数（`5.89` 表示 +5.89%）；日期=`YYYY-MM-DD`（北京时间交易日）。

## 1. 缺失语义（红线）

- **数据不虚造**：任何字段缺失、数据源降级、脏行被丢弃时，一律显式 `null`，并在响应级带 `degraded` 标记与 `reason`。
- 绝不用 0、空字符串、估算值顶替缺失；"没有数据" 与 "数据为 0" 是两个语义。
- 上游不可达时 SDK 返回 `{ ok:false, degraded:true, reason }` 信封（见 §7 错误码），不抛裸异常到策略层。

## 2. 数据域：klines（日K）

**字段名以 SDK 实际出参为准（camelCase，与 `KlineRow` 实现同构；PM 复检定稿）**。字段表（升序返回，按 `date` 升序；**全字段精确锁**，消费方不得假设表外字段）：

| 字段 | 类型 | 单位 | 缺失语义 | 说明 |
|------|------|------|----------|------|
| `code` | string | - | 必有 | 规范化代码（`SH600519` / `SZ000001` / `BJ830001`），全行一致 |
| `date` | string | - | 必有 | 交易日 `YYYY-MM-DD` |
| `open` / `high` / `low` / `close` | number | 元 | 必有 | 复权后同尺度换算（见下） |
| `volume` | number \| null | 手/股（上游口径） | 显式 null | 上游缺成交量时为 null，不虚造 0 |
| `source` | string \| null | - | 显式 null | 该行落库时的数据源标识（如 `tencent`）；历史行缺失/来源不明为 null（仅诊断用，消费方不得做分支依据） |
| `updatedAt` | string | - | 必有 | 该行最近一次落库时间（ISO 8601 UTC，如 `2026-01-01T00:00:00Z`；仅诊断用） |
| `adjFactor` | number \| null | 倍 | 显式 null | 后复权因子，上市首日=1；未入库/因子源降级为 null |
| `qfqPrice?` | number \| null | 元 | 显式 null | 预计算前复权价缓存；本链路恒为 null（qfq 取数时按因子现算） |
| `amount?` | number \| null | 元 | 显式 null | 成交额（Q2 增补，W2 回测 ADV20 口径依赖）：**新写入路径可得才落**（腾讯 tx 源 amount 列），存量行与源不带时为 null，不回填不虚造；人工估算基准 = volume×100×close（A股一手=100 股） |

> 注：数据库列名为 snake_case（`adj_factor`/`qfq_price`/`amount`），SDK 出参统一 camelCase（`adjFactor`/`qfqPrice`）——本文档字段表以 SDK 出参（camelCase）为准，快照锁按本表全字段集合锁定。

- 响应级降级语义（PM 复检定稿）：
  - 部分行返回（本地有行、上游同步失败）→ `ok:true + degraded:true + reason`（本地存量可能**过期/不完整**，消费方必须检查 `degraded` 再决定是否可用于信号）；
  - 无可用行（本地 0 行且同步失败）→ `ok:false + degraded:true + reason`（不返回空成功）；
  - 同步成功（或本地行数已满足请求、未触发同步）→ `ok:true + degraded:false`。
- **factorNote 信封字段（Q2 增补二，「静默降级显式化」红线补丁）**：`ok:true` 信封带 `factorNote: string | null`（因子回填结果摘要：`updated:N` / `skipped:reason` / `error:msg`；未触发同步时 null）：
  - W2 实测教训：首轮批量 44/46 只 adj_factor 覆盖 0%，因子回填失败被静默吞（只打日志/note 不向调用方暴露）——违反本契约「静默降级显式化」；
  - **qfq/hf 口径**：返回行中存在缺因子行（`adjFactor` 为 null）时，`degraded:true + reason:"复权口径因子回填未完成：N/M 行缺因子…"`（applyAdjust 对缺因子行跳过缩放，qfq 序列会原价/复权价混尺，价格口径可能失真，消费方据此决定可用性）；
  - **none 口径**：仅透出 `factorNote`，不降级（替身/hermetic 测试无因子源属预期，不算数据面故障）；
  - 首轮漏写根因（W2 实测，供 Q3 复现）：疑侧车因子接口冷启动/上游限流——批量连跑时逐只回填失败，重试即补齐（46/46），klines() 侧已改为显式降级暴露。

- 复权参数 `adjust: none | qfq | hf`，复权口径=**按 adj_factor 读取时现算**（与现有 `applyAdjust` 语义完全一致）：
  - `none`：原样；
  - `hf`：后复权，全字段 × 该行 `adj_factor`（因子缺失视为 1，原样）；
  - `qfq`：前复权，全字段 × (该日因子 / 最新因子)，最新一根与盘面一致；因子整体平移随新除权发生，故不预存、每次现算。
- **count 上限（实测结论，2026-12-17）**：
  - 腾讯日K源（`web.ifzq.gtimg.cn` kline/fqkline）单次请求实测：`count=2000` 返回 2001 行（个股 sh600519 与 ETF sh510300 一致）；`count=2001` 起上游返回 `param error`。**上游单次硬上限 2001 根**。
  - 契约上限定为 **`KLINE_MAX_COUNT = 1600`**（≥1600 目标达成，单次请求即可覆盖；留 400 根余量防上游政策收紧）。
  - Node 侧 `syncKlines` 单次同步上限同批从 800 提升至 1600；`getStoredKlines` 的 `LIMIT ?`（先取最近 N 根再反转为升序）语义不变。
  - 请求 `count > 1600`：参数非法（400 语义），SDK 抛 `HttpError(400)`；不静默裁剪。
- 排序：始终升序返回（`date` 升序）。

## 3. 数据域：factors（复权因子）

| 字段 | 类型 | 缺失语义 | 说明 |
|------|------|----------|------|
| `date` | string | - | `YYYY-MM-DD` |
| `adj_factor` | number | - | 后复权因子；**腾讯源推导，上市首日锚定 1.0**（侧车 raw/qfq 收盘比值法，见侧车 `/api/factors`） |

- SDK `data.factors(code, {from,to})` 转发侧车 `GET /api/factors`（复用 `httpFetchFactor` 信封解析：`factors` 必为数组、脏行丢弃）；`from`/`to` 为可选闭区间 `YYYY-MM-DD`。
- 降级：侧车不可达/结构不符 → `{ ok:false, degraded:true, reason }`，不虚造序列。

## 4. 数据域：meta（元数据）

| 字段 | 类型 | 缺失语义 | 说明 |
|------|------|----------|------|
| `code` | string | - | 规范码 `SH600519` / `SZ000001` / `BJ830001` |
| `name` | string \| null | 显式 null | 证券简称 |
| `assetType` | `stock \| etf \| fund \| index?` | - | **etf 与 fund 是两个枚举值，不得混用**（首席官定稿）：`etf`=场内交易型基金（沪 51/56/58 开头、深 15 开头）；`fund`=场外基金（本批不识别，行情数据源补齐排 Q2，识别到前不输出 fund）；`index` 预留。识别规则只判场内 ETF，**绝不把场外基金混入 etf** |
| `board` | `main \| chinext \| star \| bse` | - | 主板 / 创业板(30) / 科创板(68) / 北交所(BJ)；ETF 无板块概念，输出 `main`（不参与板块黑名单） |
| `isST` | boolean | - | 名称含 "ST" 判定（与侧车 `is_st` 同源） |
| `listDate` | string \| null | 显式 null | 上市日 `YYYY-MM-DD` |
| `swIndustry?` | string \| null | 显式 null | 申万一级行业。**预留字段**：当前数据源无行业列，恒为 null，等侧车补字段后填充 |
| `totalShares?` | number \| null | 显式 null | 总股本（预留，本批恒 null） |
| `floatShares?` | number \| null | 显式 null | 流通股本（预留，本批恒 null） |
| `eps?` | number \| null | 显式 null | 每股收益（P2 财务字段预留位；归母净利润/营收同比等财务域本批不实现，只留 schema 位） |
| `note?` | string \| null | 显式 null | **ETF 因子事件三级标注**（Q2 增补三/五定稿；个股行为 null）。三级枚举：`verified`（拆分口径已实锤：公告 PDF 逐字比对，qfq 首末比 0.22~0.50 为正确口径非源漏）/ `pending_review`（待公告终核）/ `event_suspected`（漏事件嫌疑最高优先；512500 特标「事件存疑：价格序列无台阶佐证不足，检索指认华夏 1拆4 基准 2022-12-02 未获原文佐证（W2.6 更正），待公告原文 PDF 终核」，数值按等价不复权读取）。核验纪律：**必须原文 PDF 逐字比对基金代码+全称**（张冠李戴教训：512800=华宝银行 vs 512880=国泰证券，仅差一位；512500 误判教训：检索结论未经原文比对不得写「已证实/实锤」，W2.6 价格序列旁证不足后更正） |
| `expenseRatio?` | number \| null | 显式 null | 费率（W2.5 择优规则「费率优先→跟踪误差→ADV」依赖）：**字段预留、源待接**——源实测无费率数据，恒 null 直至接入；接入前 W2.5 继续用 volume×100×close 人工兇底口径 |
| `trackingError?` | number \| null | 显式 null | 跟踪误差（W2.5 择优规则依赖）：**字段预留、源待接**，恒 null 直至接入 |

- 数据来源：`stock_meta` 表（侧车 `/stock-meta` 全市场快照落库）+ 代码规则识别 `assetType`/`board`；表内无此行时 `meta` 返回降级（`ok:false, reason:"stock_meta 无此代码"`），不凭代码虚造名称。
- **ETF 行补源（Q2 增补二/五）**：`stock_meta` 新增可空列 `note` / `expense_ratio` / `tracking_error`（v8 迁移只增零破坏）；ETF 候选池白名单（第一批 14 只+SH510500+SH512500=16 只，按首席官候选池优先级清单）由 Node 侧 seed 落行（name 占位待侧车真名覆盖、list_date 落候选池文档「因子首日锚定」口径、note 落三级标注）；第二批余量 SH512880/SH512660/SH515030 事件未终核不落行只文档记录。侧车新增 `/etf-meta` 端点（`fund_etf_category_sina(symbol="ETF基金")`，段白名单 SH51/56/58+SZ15，LOF 16/18 不入池；行情快照源无 list_date/费率/跟踪误差字段）。北交所不补（维持黑名单），未知码 notFound 降级不回退。
- `board` 识别：SH 68→star、SZ 30→chinext、BJ 前缀→bse、其余 A 股→main；ETF（场内基金代码段）不参与 board 黑名单。

## 5. 数据域：tradeDates / limitPool

### 5.1 tradeDates

`data.tradeDates({from?,to?})` → `{ ok:true, tradeDates: string[] }`：

- 交易日字符串 `YYYY-MM-DD`，升序去重（侧车 `tool_trade_date_hist_sina`，全量日历含历史与未来）；
- `from`/`to` 可选闭区间过滤（非法格式 400）；
- 降级：侧车不可达 → `{ ok:false, degraded:true, reason }`。

### 5.2 limitPool（沿用侧车四接口语义，日期 `YYYYMMDD` 必填）

**SDK 出参为信封结构（与实现一致，QA N1c 对齐）**：成功 `{ ok:true, degraded:false, data:{…内层字段} }`；降级 `{ ok:false, degraded:true, reason }`。`data` 内层字段表：

| 侧车接口 | SDK 形态 | `data` 内层（ok:true 时） | 上游 |
|----------|----------|--------------------|------|
| `/limit-pool?date=` | `data.limitPool(date)` | `{ date, count, stocks:[…涨停池原始行] }` | `stock_zt_pool_em` |
| `/limit-height?date=` | `data.limitHeight(date)` | `{ date, max_height, distribution, stocks:[{code,name,height}] }` | 涨停池派生 |
| `/break-rate?date=` | `data.breakRate(date)` | `{ date, break_count, limit_count, break_rate, reason }`（池不可用时 `break_rate=null`+reason） | `stock_zt_pool_zbgc_em` |
| `/theme-map?date=` | `data.themeMap(date)` | `{ count, themes:[{name,change_pct,lead_stock,…}] }` | `stock_board_industry_name_em` |

- 涨停/连板/炸板/题材四接口 `data` 内层字段结构以侧车响应为准（本契约不复制原始行全字段，消费方按 `schema_version` 兼容）。
- 降级：上游失败/侧车不可达 → `{ ok:false, degraded:true, reason }`（503 语义）；缺 date → `HttpError(422)`、非法 date → `HttpError(400)`（由 SDK 抛出）。

## 6. 涨跌停价规则（limitUpPrice / limitDownPrice）

计算函数进契约：`limitPriceOf(code, prevClose, { isST?, assetType? })` → `{ limitUpPrice, limitDownPrice }`（四舍五入到分）。
**股票与 ETF 是两张表，消费方按 `assetType` 选表**（首席官定稿，防 Q3 回测用错档）。

### 6.1 股票表（A 股）

| 板块 | 常规涨跌幅 | ST |
|------|-----------|----|
| 主板（沪深，非 30/68/BJ） | ±10% | ±5% |
| 创业板（SZ 30） | ±20% | ±20%（创业板无 ST 特档，注册制后统一 20%） |
| 科创板（SH 68） | ±20% | ±20% |
| 北交所（BJ） | ±30% | ±30% |

- ST 判定以 `meta.isST` 为准；ST ±5% 仅适用于主板（沪深）。
- 基准价=昨收盘价（`prevClose`）。

### 6.2 ETF 表（场内基金，独立于股票表）

| 品种 | 涨跌幅 | 常量 |
|------|--------|------|
| 一般 ETF（宽基/行业/债券等） | ±10% | `ETF_LIMIT_PCT_DEFAULT = 0.10` |
| 双创 ETF（创业板 ETF / 科创板 ETF，即跟踪双创宽基或成分以 30/68 为主的品种） | ±20% | `ETF_LIMIT_PCT_DUAL_CREATION = 0.20` |

- 双创 ETF 判定：代码段规则 + 名称含"创业/科创/双创"关键词（名称缺失时仅按代码段保守判定，返回 `dualCRE: false` 并不虚造）。
- **实测口径声明**：ETF 涨跌停按现价规则（本表常量+文档）实现；交易所对 ETF 实际涨跌幅规则以基金法律文件/交易所公告为准，**实测若与交易所规则有出入，以后续数据修正为准**（契约先落常量化口径，不阻塞 Q3）。
- 回测端"涨跌停不可成交剔除"由消费方用 `limitUpPrice/limitDownPrice` 字段判定，**按 `assetType` 选对应表**（stock 用 §6.1，etf 用 §6.2）。

## 7. 错误码与降级语义（与侧车现有语义对齐）

| 码 | 语义 | 触发例 |
|----|------|--------|
| 400 | 参数非法 | 非法代码 / 非法 adjust / count 越界 / 非法日期格式 |
| 404 | 未知代码 | 库内无该代码的 meta 行（对 meta 域；**SDK 形态（QA N1e 对齐）**：不抛异常，返回 `{ ok:false, degraded:true, notFound:true, reason }` 信封；HTTP 化时映射 404） |
| 422 | 缺参 | 必填参数缺失（如 limitPool 无 date） |
| 503 | 显式降级 | 上游/侧车不可达：`{ ok:false, degraded:true, reason }` |

- 所有降级响应体统一：`{ ok:false, degraded:true, reason:string }`，`reason` 人读（中文），绝不虚造 ok:true。
- SDK 层错误统一以 `HttpError(status, message)` 抛出（A 形态进程内直接 try/catch）；HTTP 化时原样映射状态码。

## 8. 鉴权边界（本批为骨架，Q6 实装）

- **A 形态（本批）**：策略模块以进程内 `import { data } from "…/quant/data.js"` 消费，无网络面、无鉴权需求。但**边界铁律**：
  - 策略模块**只可 import `data.*`**（`src/server/quant/data.ts` 导出面）；
  - **不得直连 sqlite**（`src/server/db.ts`）与**不得直连侧车 HTTP**（`src/server/akshare.ts`）——数据获取必须走 SDK 封装；
  - 违反边界的模块在 code review 拒绝（契约测试锁 `data.ts` 导出面，防止误导出 db 句柄）。
- **B 形态（预留，Q6 实装）**：token 中间件占位于 `src/server/quant/auth.ts`——`createTokenAuthMiddleware(options)` 返回标准 express 中间件，本批仅提供占位实现（`Q6_NOT_IMPLEMENTED` 常量 + 文档），不挂载到任何路由；挂载点与配置约定见 `auth.ts` 头注释。

## 9. 风险上下文 riskContext（策略维度，PM 定稿）

`data.riskContext()` 出参：

```jsonc
{
  "ok": true,
  "degraded": false,
  "rules": {                       // 定稿（PM 15:44）：按规则名 key 的对象映射（与实现同构）
    "max_monthly_trades": { "enabled": true, "params": { "limit": 20 } },
    "sector_exposure":     { "enabled": true, "params": { "maxPct": 40 } },
    "single_position":     { "enabled": true, "params": { "maxPct": 30 } },
    "anomaly_surge":       { "enabled": true, "params": { "surgePct": 3.0, "windowMs": 300000 } },
    "anomaly_volume":      { "enabled": true, "params": { "volumeRatio": 2.0 } },
    "anomaly_limit":       { "enabled": true, "params": { "upPct": 9.9, "downPct": -9.9 } }
  },
  "blacklist": {                   // 黑名单口径（不含持仓明细）
    "st": true,                    // ST 股禁入
    "newStockMinDays": 120,        // 次新：上市不足 120 自然日禁入
    "bse": true                    // 北交所禁入
  }
}
```

- **rules 形态定稿（PM 15:44）**：按规则名作 key 的**对象映射**，每项 `{ enabled, params }`——SDK 实现与契约同构（键序不承诺，消费方按名取值）；契约测试锁对象映射形态。
- **规则不可得 ≠ 没有规则（首席官定稿；N1f 两分支澄清）**：
  - **表不存在**（新库未初始化，sqlite `no such table`）→ 读侧按默认规则集兇底（六规则 enabled+默认 params，黑名单常量），`ok:true`——新库无用户配置，默认集即正确语义；
  - **表存在但读不到**（读取抛错/结构破坏等异常）→ **fail-closed**：`ok:false + degraded:true + reason`，绝不返回空 rules 当「无规则」（禁止静默兇底掩盖真实故障）。
- **不含持仓明细**（持仓不对策略开放——PM 定稿）。六规则当前值来自 `risk_rules` 表读取路径（不落库、不写库）；黑名单口径为常量。
- 持仓明细、成交记录不在本契约任何数据域内，策略侧永远拿不到。

## 10. 版本记录

| 版本 | 日期 | 变更 |
|------|------|------|
| contract-v1 | 2026-12-17 | 初版：klines/factors/meta/tradeDates/limitPool + 涨跌停双表 + 错误码 + 鉴权边界（Q1 定稿执行） |
| contract-v1（修正） | 2026-12-17 | PM 复检修正：§2 klines 字段表向 SDK 实际出参对齐（camelCase，含 code/source/updatedAt 全字段精确锁）+ 同步失败降级语义（部分行 degraded:true / 无行 ok:false）；§9 riskContext rules 形态定稿为对象映射 + 规则不可得显式降级；backtest-defaults 补月交易计数口径（R2.4 买入回合，与 risk_rules 笔数口径取严） |
| contract-v1（Q2） | 2026-12-17 | Q2 策略注册批演进（全部只增）：§2 klines 行加 `amount`（成交额，存量 NULL 不回填）+ 信封加 `factorNote` 与 qfq/hf 因子未完成显式降级（静默吞修复）；§4 meta 加 `note`（ETF 因子事件三级标注 verified/pending_review/event_suspected）/`expenseRatio`/`trackingError`（字段预留源待接恒 null）+ ETF 候选池白名单补源口径（侧车 /etf-meta + Node seed 16 只）；§9 risk_rules 两分支澄清（表不存在→默认集兇底 / 表存在读不到→fail-closed 降级）；limitPool 出参信封向实现对齐（Q1 修正批已改，本版补记录） |
| contract-v1（Q2 修复批） | 2026-12-18 | PM 复检修复批（无字段变更，语义澄清）：策略生命周期语义定稿——active 全量产出；**paused 只停新入场：仍参与扫描但只产出 exit/sell 信号**（落 scan_results 正常留痕、signal_json 附 pausedExit:true，buy 丢弃）；**retired 不可复活**（enable 409+reason「请用新 name 重新注册」，同名 register 也拒）；/api/strategies 写路径归一 registry 唯一写入点（params 更新必递增 params_version） |
