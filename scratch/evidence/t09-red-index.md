# T09 先红索引（case → 注入点 → 断言）

先红证据：`t09-red-full.log`（10 tests 全红——`ERR_MODULE_NOT_FOUND: exposures.ts`，模块未实现）。
绿灯证据：`t09-green-full.log`（512 tests = 507 pass + 0 fail + 5 skip，基线 502 只增不减 +10 为本批新测）。
本批绿灯：`t09-green-t09-only.log`（10/10 pass）。

## 破坏矩阵（若不实现则出现的错误行为）

| # | 用例 | 注入点（错误行为） | 断言 | 先红原因 | 接线后 |
|---|------|--------------------|------|----------|--------|
| M1 | E11 部分缺价 | 现实现汇总市值按缺值加零、成本取全部 → totalPnl = 105−200 = **−95 假亏损**（E11 原缺陷） | 行级 +5 正常；totalPnl=null + missingReason=PARTIAL_QUOTES；totalCost=200；valuation 留痕 | 红：模块不存在（ERR_MODULE_NOT_FOUND） | 绿 |
| M2 | E11 全量未知 | 全缺价 → 市值加零冒充 0 | totalMarketValue=null / totalPnl=null / missingReason=ALL_QUOTES_MISSING / 行级全 null | 红 | 绿 |
| M3 | E11 全量有价回归 | 修过头把全有价场景也算错 | totalMarketValue=205 / totalPnl=+5 / 权重 51.22+48.78=100 | 红 | 绿 |
| M4 | C09-2 无汇率跨币 | 加总不同币种原值（CNY+HKD+USD 原值直加 = 虚构汇率=1） | byCurrency 三桶分列（原币）；totalMarketValue/totalPnl=null；gaps 含 FX_RATE_UNAVAILABLE×2 | 红 | 绿 |
| M5 | C09-2 汇率可得折算 | 缺 fxRates 注入口 / 折算不实现 | totalMarketValue=643.7+70720×0.92=65706.1（CNY 基准）；fxBase="CNY"；无 FX gap | 红 | 绿 |
| M6 | C09-3 现金未核 | 现金缺席被当 0 计入总权益权重 / 无独立状态 | availableCash.status=UNKNOWN（amount=null）；totalEquity=null；exposureBasis=POSITIONS_ONLY；gaps 含 CASH_UNVERIFIED | 红 | 绿 |
| M7 | A09 部署态 | 不挂路由 → Express 404（无 v2 信封） | 200 + ok:true + degraded:true（缺价）+ coverage + riskVersion + gaps + 桶级 coverage | 红：404 无 code | 绿 |
| M8 | A09 asOf 校验 | 非真实日历日 2026-02-31 放行 | 400 + ok:false + code=INVALID_ASOF；空持仓 200 空集（expected=0 真实零） | 红 | 绿 |
| M9 | C09-4 CRUD+409 | PUT 带 If-Match 不比对 → 静默覆盖并发修改 | 旧 CRUD 语义不变（POST 201/PUT 200/DELETE 200/404）；过期 If-Match → 409 + code=STATE_CONFLICT + 数据不动 | 红 | 绿 |
| M10 | C09-4 旧端点保留 | A09 改造破坏 PUT /api/risk/rules/:name 与 GET /api/rules | 两者照常 200；single_position params.maxPct=40 生效 | 红 | 绿 |

## 先红原因说明

10 用例在基线 f89b46f 全红：`src/server/exposures.ts` 不存在（ERR_MODULE_NOT_FOUND），
且现有 portfolio.ts 存在 E11 缺陷（缺值加零 + 成本取全部 → −95 假亏损）。见
`t09-red-full.log`（首个 red 运行，模块级导入失败）。

## 语义锚点（07 A09 / 04 R09 / 12 C09 / PM 口径）

- **缺价不制造亏损**（C09-1）：部分缺价 → totalPnl=null+PARTIAL_QUOTES；全量未知 →
  totalMarketValue=null+ALL_QUOTES_MISSING；已估值部分在行级正常显示。
- **币种拆分**（C09-2）：SH/SZ→CNY、HK→HKD、US→USD（代码前缀映射，非行情源）；
  无有效汇率不折算（gaps 显式 FX_RATE_UNAVAILABLE）；跨币汇总仅单币种或全部汇率可得。
- **现金未知**（C09-3）：availableCash.status="UNKNOWN" 独立状态（PM 口径：首页独立
  「现金未核」展示）；totalEquity=null（缺现金不算总权益权重）。
- **审计可回溯**（R09 §5）：summary.valuation / data.valuation 留痕参与行/缺价行/缺汇率币种。
- **409 修改冲突**（07 A09 共用规则「修改带 If-Match，过期拒绝」）：PUT /api/positions/:id
  带 If-Match 过期 → 409 STATE_CONFLICT；不带 If-Match 的旧调用零变化（兼容）。
- **固定纪律高于自定义配置**（R09 原则）：PUT /api/risk/rules/:name 与 GET /api/rules 保留；
  估值侧风控规则应用（scan/advice/decisionGate 消费 risk_rules）不变。

---

## PM 终审修复批追加矩阵（F2/F3/O-1，2026-12-24，基线 2510dc6）

先红证据：`t09fix-red-node.log`（30 用例 2 红：O-1 actual 0 !== null；F3 t1_missing_reason=null）。
绿灯证据：`t09fix-green-full.log`（Node 560 = 555 pass + 0 fail + 5 skip，基线 558 只增不减 +2 为本批新测）、`t09fix-playwright.log`（含 F2 独立徽章断言，ALL CHECKS PASSED）。

| # | 用例 | 注入点（错误行为） | 断言 | 先红原因 | 接线后 |
|---|------|--------------------|------|----------|--------|
| F3-1 | signal-tracker 缺价分支缺因落库 | v15 加列后 UPDATE 13 占位 vs 11 实参 → RangeError 被 catch 吞掉，缺因落库死代码 | t1_missing_reason=「信号价缺失…不回填不虚造」落库；t5_missing_reason=null；updated_at 前进（触达 UPDATE） | 红：actual null | 绿 |
| O-1a | 有持仓+全缺价 | 跨币 crossOk=单币种分支 sumInCny(空已估值集)=0 → 顶层冒充归零（与桶级 null 口径不一致） | 顶层 totalMarketValue/totalPnl=null；CNY 桶 totalMarketValue=null；coverage 0/1；ALL_QUOTES_MISSING gap | 红：actual 0 !== null | 绿 |
| O-1b | 空持仓 | 修过头把空持仓也算 null | 顶层 totalMarketValue=0/totalPnl=0（真实零语义）；byCurrency 空集；coverage 0/0 | 红：随 O-1a 一并验证（修复前空仓 0 通过、修复后仍 0） | 绿 |
| F2-1 | 独立现金未核徽章（Playwright） | 「现金未核」仍拼进 #positions-meta h2 hint 文案（与行情缺失混排、无独立状态元素） | #cash-status-badge 独立元素可见、文案=现金未核、class=cash-badge unknown、A09 availableCash.status=UNKNOWN 对应；#positions-meta 不含「现金未核」 | 红：由 Playwright 内容断言承载（修复前元素不存在 count=0） | 绿（log 行 `cash badge: "现金未核" class=cash-badge unknown a09Status=UNKNOWN`） |

语义锚点（PM 终审口径）：
- **O-1**：有持仓但该桶/顶层全缺价 → totalMarketValue=null（不展示 0）；只有空持仓才允许 0；顶层与 byCurrency 桶同口径。
- **F2**：首页独立「现金未核」状态元素（badge/status），独立于 h2 hint，读 A09 availableCash，不与行情缺失混排。
- **F3**：缺价分支补齐 13 实参，reason 正确映射 t1_missing_reason，t5 保持 null（该分支只指认 T+1 缺因，不虚造 T+5）。
