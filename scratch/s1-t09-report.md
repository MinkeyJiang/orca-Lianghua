# S1-T09 交付报告：持仓与估值（A09 exposures + E11 估值语义修复）

基线：main@f89b46f（tag s1-t06-merged）· 分支 `MinkeyJiang/s1-t09` · 工作区 s1-t09
日期：2026-12-24 · 执行：worker s1-t09（task_f1e597265442）· 监督：orca_session_id:4cc924c1

---

## 1. 结论速览

| 验收项 | 结果 |
|---|---|
| ① A09 GET /api/v2/exposures（07 A09 契约） | ✅ index.ts:143-171 挂载；`?asOf=` 校验（非法 → 400 INVALID_ASOF v2 信封）；data=byCurrency/coverage/availableCash/riskVersion/gaps + 跨币口径与审计块；ok/degraded/reason/traceId 信封（部分估值 200 + degraded:true + reason=PARTIAL_VALUATION） |
| ② E11 缺价不制造亏损（C09-1） | ✅ portfolio.ts 重写：汇总市值只合计已估值行、成本取全部；totalPnl 仅全量可估为数值，否则 null+missingReason（PARTIAL_QUOTES/ALL_QUOTES_MISSING）；E11 场景（两笔成本各 100、仅一笔报 105）行级 +5 正常、总盈亏 null——不再 −95 |
| ③ 币种拆分（C09-2） | ✅ exposures.ts byCurrency 按代码前缀分桶（SH/SZ→CNY、HK→HKD、US→USD）；无有效汇率不折算不造汇率（gaps 显式 FX_RATE_UNAVAILABLE）；跨币汇总仅单币种或汇率齐备（注入 fxRates，CNY 基准） |
| ④ 现金未知不算总权益权重（C09-3） | ✅ availableCash.status="UNKNOWN" 独立状态（amount/currency=null，不虚造 0）；totalEquity=null；exposureBasis="POSITIONS_ONLY"；gaps 含 CASH_UNVERIFIED；前端 app.js meta 行独立「现金未核」状态展示（PM 口径） |
| ⑤ 持仓增删改回归（C09-4） | ✅ POST/PUT/DELETE /api/positions、GET /api/positions 旧契约不变；PUT 增量支持 If-Match：过期 → 409 STATE_CONFLICT（不带 If-Match 的旧调用零变化）；PUT /api/risk/rules/:name 与 GET /api/rules 保留（固定纪律高于自定义配置） |
| ⑥ 审计可回溯（R09 §5） | ✅ summary.valuation（行级参与/缺价清单）+ data.valuation（含 currenciesUnknownFx/allQuotesKnown/fxAvailable）+ 桶级 coverage/missingQuoteCodes + gaps 逐项显式 |
| QA 数字 | tsc 0 错 · Node **512 = 507 pass + 0 fail + 5 skip**（基线 502 只增不减，+10 为本批新测）· pytest **56 保持**（44.19s）· Playwright 隔离库全绿（ALL CHECKS PASSED，总市值 153,091.50 CNY等值 正常渲染）· 生产库零写入（SHA-256 before=after=`3c943d05…`，uv=13，mtime/行数五重一致） |

---

## 2. A09 接口 Schema（GET /api/v2/exposures?asOf=YYYY-MM-DD）

### 2.1 成功信封（200）

```json
{
  "ok": true,
  "degraded": true,                      // 缺价或有 gaps 时 true
  "reason": "PARTIAL_VALUATION",         // PARTIAL_VALUATION / HAS_GAPS / null
  "traceId": "exp-1766550000000",
  "data": {
    "asOf": "2026-12-24",
    "byCurrency": [
      {
        "currency": "CNY",
        "totalMarketValue": 105.0,       // 已估值合计（本币原值）；桶内全缺 → null
        "totalCost": 100.0,              // 成本不依赖行情，恒可得
        "totalPnl": 5.0,                 // 桶内全部行有价 → 数值；否则 null（不造亏损）
        "positionCount": 1,
        "coverage": { "quoted": 1, "total": 1 },
        "missingQuoteCodes": []
      }
    ],
    "coverage": { "quoted": 1, "expected": 2 },   // 全仓行情覆盖率
    "availableCash": { "status": "UNKNOWN", "amount": null, "currency": null },
    "riskVersion": "risk-rules:ab12cd34ef567890",  // risk_rules 生效集 digest（riskRulesDigest 复用）
    "gaps": [
      { "kind": "QUOTE_MISSING", "code": "HK00700", "detail": "缺实时报价：市值/盈亏未估值（不计入合计，不加零冒充）" },
      { "kind": "FX_RATE_UNAVAILABLE", "currency": "HKD", "detail": "缺 HKD→CNY 有效汇率：不折算、不跨币汇总（不造汇率）" },
      { "kind": "CASH_UNVERIFIED", "detail": "现金未核：无现金账本数据源，独立状态展示，不计入总权益权重（PM 口径）" }
    ],
    "totalMarketValue": null,        // 跨币口径不成立时 null（多币缺汇率）
    "totalPnl": null,
    "fxBase": "CNY",
    "exposureBasis": "POSITIONS_ONLY",  // 现金未核不计入总权益（显式口径）
    "totalEquity": null,                // 缺现金：含现金总权益不可得（不虚造）
    "valuation": {
      "valuedCodes": ["SH510500"],
      "missingCodes": ["HK00700"],
      "currenciesUnknownFx": ["HKD"],
      "allQuotesKnown": false,
      "fxAvailable": false
    }
  }
}
```

### 2.2 错误信封（400）

`?asOf=2026-02-31`（非真实日历日）→ `400 { ok:false, degraded:false, reason:"非法的 asOf 参数…", code:"INVALID_ASOF", retryable:false, field:"asOf", traceId, data:null }`。校验用回写比对（`Date.parse` 会把 2026-02-31 滚成 3 月 3 日，必须回写验证）。

### 2.3 409 修改冲突（PUT /api/positions/:id 带 If-Match）

`If-Match` ≠ 当前 updated_at → `409 { ok:false, code:"STATE_CONFLICT", retryable:false, field:"If-Match", data:{ id, currentUpdatedAt } }`（07 A09 共用规则「修改带 If-Match，过期拒绝」）；不带 If-Match 的旧调用零变化（兼容）。

---

## 3. 估值语义说明（E11 修复核心）

**修复前（E11 缺陷，01 证据）**：portfolio.ts 汇总市值 `sum(r.marketValue ?? 0)`（缺值加零），成本取全部行 → 两笔各成本 100、仅一笔报价市值 105 时 totalPnl = 105 − 200 = **−95 假亏损**。

**修复后语义**（src/server/portfolio.ts + src/server/exposures.ts 同口径）：

| 维度 | 语义 |
|---|---|
| 行级 | 缺报价 → marketValue/pnl/pnlPercent = null（契约不变，前端按 — 渲染） |
| 汇总市值 | 只合计已估值行（缺价行不计入、不加零冒充）；全量未知（零行可估且持仓非空）→ null |
| 汇总成本 | 仍取全部（成本不依赖行情，真实可得） |
| totalPnl | 仅全部持仓可估时为数值（=Σ已估值市值−Σ全部成本，口径一致）；部分缺价/全量未知 → **null + missingReason**（PARTIAL_QUOTES / ALL_QUOTES_MISSING）——已估值部分在行级正常显示 +5，总账显式未知 |
| 权重 | 分母=已估值市值合计（缺价行不摊权重、不摊薄他人） |
| 空持仓 | 零值真实语义（0，非 null——无持仓是事实而非缺失） |
| 审计 | summary.valuation / data.valuation 留痕参与行、缺价行、缺汇率币种（R09 §5） |

---

## 4. C09 四场景对照（12 C09 验收）

| 场景 | 验收要求 | 实现 | 测试 |
|---|---|---|---|
| C09-1 缺价不制造亏损 | 部分缺价 → 已估值部分正常算盈亏（+5），全量未知分列（总盈亏 null+missingReason）；禁止缺值加零 | portfolio.ts/exposures.ts：只合计已估值行；totalPnl 仅 allKnown 为数值；missingReason 两值枚举 | 用例 1-3（部分 +5/null、全量 null、全有价回归 +5）✅ |
| C09-2 币种拆分 | 混合币种按币种分列；无有效汇率不折算（不造汇率）；跨币汇总仅汇率可得时 | currencyOf 前缀映射分桶；fxRates 注入面（不接新源）；crossOk = 单币种 ‖ 汇率齐备；缺汇率 → FX_RATE_UNAVAILABLE gap + null | 用例 4-5（无汇率三桶分列/null；注入 fxRates 跨币折算 CNY 基准 65706.1）✅ |
| C09-3 现金未知 | 现金未核=独立状态字段（PM 口径：首页独立「现金未核」状态展示）；缺现金不算总权益权重；现金与持仓分列 | availableCash.status="UNKNOWN"（独立字段，amount=null 不虚造）；totalEquity=null；exposureBasis="POSITIONS_ONLY"；app.js meta 行「现金未核」独立状态文本 | 用例 6 ✅ |
| C09-4 增删改回归 | 既有持仓 CRUD 与 409 修改冲突语义不破；保留旧持仓编辑与 PUT /api/risk/rules/:name | POST 201/PUT 200/DELETE 200/GET 200 语义不变；PUT 增量 If-Match 过期 → 409 STATE_CONFLICT（不带则零变化）；risk rules 端点与估值侧应用（scan/advice/decisionGate 消费 risk_rules）不动 | 用例 9-10 ✅ |

---

## 5. 破坏矩阵（先红索引）

完整矩阵见 [t09-red-index.md](scratch/evidence/t09-red-index.md)（M1-M10：E11 部分缺价/全量未知/全有价回归、无汇率跨币、汇率可得折算、现金未核、A09 部署态、asOf 校验、CRUD+409、旧端点保留）。

先红证据：[t09-red-full.log](scratch/evidence/t09-red-full.log)（基线 f89b46f 上 10 用例全红：exposures.ts 模块不存在 ERR_MODULE_NOT_FOUND + 现实现 E11 缺陷）。
绿灯证据：[t09-green-full.log](scratch/evidence/t09-green-full.log)（512 = 507+0+5）、[t09-green-t09-only.log](scratch/evidence/t09-green-t09-only.log)（本批 10/10）。

---

## 6. 改动清单（file:line）

| 文件 | 改动 |
|---|---|
| `src/server/exposures.ts`（新增，~440 行） | A09 数据装配：currencyOf 币种映射、ExposuresData/CurrencyBucket/ExposureGap 类型、buildExposures（分桶+跨币口径+gaps+riskVersion+审计）、isValidCalendarDate（回写比对） |
| `src/server/portfolio.ts`（重写） | C09-1 语义：只合计已估值行、totalPnl 仅 allKnown 为数值、missingReason、valuation 审计；注入面 quotesFn/listPositionsFn（hermetic 夹具）；空持仓零值真实语义 |
| `src/shared/types.ts` | PortfolioSummary 扩展：totalMarketValue/totalPnl/totalPnlPercent 可 null + missingReason + valuation 审计块（带契约注释） |
| `src/server/index.ts` | (a) GET /api/v2/exposures 路由（L143-171，asOf 校验 400 INVALID_ASOF + v2 信封）；(b) PUT /api/positions/:id 增量 If-Match 比对（L106-124，过期 → 409 STATE_CONFLICT，不带零变化）；import exposure 模块 |
| `src/public/app.js` | renderPositions：totalMarketValue/totalPnl null → 「未知（行情缺失，不冒充 0）」+ muted；meta 行独立「现金未核」状态文本（PM 口径；仅持仓相关组件，四页大改属 T11） |
| `tests/t09-exposures.test.ts`（10 用例） | 先红→绿：E11 三态、C09-2 两态、C09-3、A09 部署态+asOf 校验、CRUD+If-Match 409、risk rules 保留 |

未触碰（红线核对）：signal-tracker.ts、observation（T10/T12 面）、quality/、snapshot/（T05/T06 已验收）——`git diff --stat` 仅上表 5 文件 + 新增 exposures.ts。

---

## 7. 遗留风险与口径说明

1. **币种按代码前缀推导**（SH/SZ→CNY、HK→HKD、US→USD）：positions 表无 currency 列；历史库未迁移（生产 uv=13 不动）。若未来出现非三市场代码 → 落 UNKNOWN 桶显式分列（不虚造币种）。
2. **汇率无生产数据源**：fxRates 仅注入面（hermetic 夹具）；生产默认无汇率 → 含非 CNY 持仓时跨币汇总 null + FX_RATE_UNAVAILABLE gap。后续接汇率源时只需在 index.ts 装配处传入，A09 契约不变。
3. **现金无账本数据源**：availableCash 恒 UNKNOWN、totalEquity 恒 null（T13/纸面账本未来项）；若接现金账本 → status=VERIFIED+amount，exposureBasis 可升级。
4. **权重分母口径=POSITIONS_ONLY**：现金未核不计入总权益权重（PM 拍板）；若现金核验后需含现金口径，需重算权重分母。
5. **If-Match 仅覆盖 PUT /api/positions/:id**：07 共用规则的其它修改端点（如 rules）未加 If-Match（A09 要求保留旧语义；如需扩展属后续批次）。
6. **前端展示为最小改造**：app.js 仅持仓汇总块与 meta 行（未知值显式化 + 现金未核状态）；首页/四页完整展示形态属 T11（T11 聚合层将读 A09）。
7. **asOf 目前为直通标注**：报价为实时链路，历史 asOf 不做点时回溯估值（快照点时查询属 T06 面已交付能力，本批不叠加）；asOf 仅校验+透传+审计。

---

## 8. 消费方式（T11 聚合层）

- **A09 是首页/看板的推荐数据源**：`GET /api/v2/exposures` 一次返回币种拆分、覆盖率、现金状态、gaps——首页「总市值/总盈亏/现金未核/行情缺失」四态可直接映射 data 字段，无需前端自行加总（避免再造 E11）。
- **degraded/reason 语义**：`degraded:true` + `reason:"PARTIAL_VALUATION"` = 有缺价；`reason:"HAS_GAPS"` = 全量有价但有现金/汇率缺口；两者兼有为 PARTIAL_VALUATION 优先。前端据此选择展示形态（T11）。
- **旧端点 /api/positions 保留**（含新增 nullable 字段+valuation 审计），现有渲染零破坏；新前端应逐步切 A09。
- **现金未核状态**：读 `data.availableCash.status === "UNKNOWN"` 渲染独立「现金未核」状态，勿把 null 当 0 展示。

---

## 9. 证据索引（scratch/evidence/）

| 文件 | 内容 |
|---|---|
| t09-red-full.log | 先红全量日志（模块不存在 + E11 缺陷，基线 f89b46f） |
| t09-red-index.md | 先红索引 + 破坏矩阵 M1-M10 |
| t09-green-full.log | 绿灯全量（512 = 507 pass + 0 fail + 5 skip） |
| t09-green-t09-only.log | 本批 10/10 pass |
| t09-playwright.log | Playwright 隔离库 ALL CHECKS PASSED（exit 0） |
| t09-pytest.txt | sidecar pytest 56 passed（44.19s） |
| t09-prod-before.txt / t09-prod-after.txt | 生产库零写入核验（SHA-256/mtime/size/uv/行数五重一致） |

生产库核验：before/after SHA-256 同为 `3c943d05d83c9bf89a395f4181517b818100f7f7b56228bcff286dacb307ec64`，mtime 2026-12-17T16:44:31 未变，uv=13，全表行数逐项一致 → **零写入**（Playwright/自测均用隔离临时库，只读核验用 readonly 连接）。