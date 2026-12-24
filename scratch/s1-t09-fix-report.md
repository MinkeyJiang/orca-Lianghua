# S1-T09 修复报告：PM 终审三件修复（F2/F3/O-1，任务 task_90593c2645bb / ctx_6a1c8ef4ff29）

基线：`integration/s1-batch1@2510dc6`（tag s1-batch1-f1fixed；MinkeyJiang/s1-t09 fast-forward 至该点——批1合入时 83b5811 已被吸收，merge 为 no-op fast-forward，coordinator 确认）。
分支：`MinkeyJiang/s1-t09`（继续，不换分支不 push 不合并 main）。
先红证据：`scratch/evidence/t09fix-red-node.log`（30 用例 2 红）。

---

## 1. 结论速览

| 项 | 结果 |
|---|---|
| F2 独立现金未核状态 | ✅ index.html `#cash-status-badge`（summary-bar 内独立 span.badge，`hidden` 起步）；app.js `renderCashStatusBadge()` 读 A09 `availableCash.status`（UNKNOWN→「现金未核」unknown 态 / VERIFIED→绿色已核态+金额），A09 不可达→隐藏不虚造；`#positions-meta` 不再拼「现金未核」；verify-playwright 新增 F2-1 断言块（元素存在/可见/文案/class/meta 不含现金未核/A09 status 对应），log 行 `cash badge: "现金未核" class=cash-badge unknown a09Status=UNKNOWN` |
| F3 缺价分支缺因落库 | ✅ signal-tracker.ts 缺价分支 11 实参补齐为 13（v15 UPDATE 占位：t1_return/t1_date×2/t5_return/t5_date×2/t1_missing_reason×2/t5_missing_reason×2/status/updated_at/id）；reason 正确映射 t1_missing_reason（CASE 条件+取值各一），t5_missing_reason 传 null/null（不覆写不虚造）；回归断言缺因落库+updated_at 前进 |
| O-1 全缺价 null 口径 | ✅ exposures.ts 汇总分支新增 `quotedRows.length === 0 → null`（有持仓+全缺价：顶层与 byCurrency 桶同口径 null）；空持仓保持 0（真实零语义）；两组用例先红后绿（红：actual 0 !== null） |
| 先红后绿 | O-1a/F3-1 两用例基线红（`t09fix-red-node.log`：actual 0!==null / t1_missing_reason=null）→ 修复后 30/30 绿（`t09fix-green-face.log`） |
| QA 全量 | tsc 0 错 · Node **560 = 555 pass + 0 fail + 5 skip**（批1 基线 558 只增不减，+2 为本批新测）· pytest **56 passed**（44.34s）· Playwright 隔离库 **ALL CHECKS PASSED**（含新 F2 徽章断言）· 生产库零写入（SHA-256 before=after=`3c943d05…`，uv=13，mtime/size 不变） |

---

## 2. 逐件修复记录

### 2.1 F2：独立「现金未核」状态元素（前端 + verify-playwright）

**根因**：首批交付把「现金未核」拼进 `#positions-meta`（h2 的 hint 文案），与行情缺失列表混排——是普通文案不是独立状态元素，不符 PM 口径「首页显示独立现金未核状态」。

**修复**（3 处）：
1. `src/public/index.html`：summary-bar 末尾新增 `<span id="cash-status-badge" class="cash-badge unknown" role="status" hidden></span>`（独立元素、`hidden` 起步防虚造）；配套 `.cash-badge` CSS（unknown=琥珀警示边框态 / verified=绿色已核态）。
2. `src/public/app.js`：
   - `state.exposures` 新字段（A09 载荷）；
   - `loadExposuresStatus()`：GET `/api/v2/exposures`，失败→`state.exposures=null` 徽章隐藏（不虚造状态、不阻塞持仓渲染）；
   - `renderCashStatusBadge()`：读 `state.exposures.availableCash`——`status==="VERIFIED"`→绿色「现金已核（金额）」；`"UNKNOWN"`→「现金未核」unknown 态；无数据→hidden；
   - `#positions-meta` 回归纯行情文案（`（行情缺失：…）`/`（N 只）`），不再拼「现金未核」；
   - 挂载点：`init()` 与 `refreshAll()` 的 `Promise.all` 各加 `loadExposuresStatus()`。
3. `scripts/verify-playwright.ts`（F2-1 断言块，接在总市值断言后）：
   - `#cash-status-badge` count===1（独立元素存在）；
   - waitFor visible + 文案 ===「现金未核」（A09 status=UNKNOWN 对应）；
   - class 含 `cash-badge unknown`；
   - **独立性**：`#positions-meta` innerText 不得含「现金未核」（修复前实现下此断言红：元素 count=0/文案混排）；
   - 数据源一致性：复读 A09 断言 `availableCash.status==="UNKNOWN"`。
   - 修复前红态说明：元素不存在（count=0）即 push failure——UI 断言承载先红（与 t11fix 先例同模式）。

### 2.2 F3：signal-tracker 缺价分支 13 实参补齐（T10 关联面，动前已读实现）

**根因**：T10 在 v15 给 signal_tracker 加列后，`backfillTrackerReturns` 的 UPDATE 占位扩到 13 个（t1/t5 各加 missing_reason CASE 条件+取值），但缺价分支 `update.run(…)` 仍传 11 个实参 → better-sqlite3 抛 RangeError → 被单行 `catch` 吞掉 → 缺价分支变死代码，`t1_missing_reason` 从不落库。

**修复**（`src/server/signal-tracker.ts` 缺价分支）：补齐 13 实参并逐位注释对齐占位序——
`t1_return=null`、`t1_date×2=null`、`t5_return=null`、`t5_date×2=null`、`t1_missing_reason×2="信号价缺失（trigger_price_missing=1）不回填不虚造"`（CASE 条件非空触发写入）、`t5_missing_reason×2=null`（保持 null：该分支只指认 T+1 缺因，不虚造 T+5 缺因）、`status="tracking"`、`updated_at=now`、`WHERE id=row.id`。

**回归**（`tests/signal-tracker.test.ts` 缺价用例扩展，先红后绿）：
- `row.t1_missing_reason === "信号价缺失（trigger_price_missing=1）不回填不虚造"`（红：修复前 null——死代码）；
- `row.t5_missing_reason === null`；
- `row.updated_at > NOW`（缺价分支真实触达 UPDATE；修复前异常被吞 updated_at 不变）。

### 2.3 O-1：有持仓全缺价 → null（顶层与 byCurrency 同口径）

**根因**：`buildExposures` 汇总分支只有「空持仓→0」与「crossOk→sumInCny(已估值集)」两态；有持仓+全缺价时 quotedRows 为空集，若 crossOk（如单币种）成立 → `sumInCny([])=0` → 顶层冒充「已估值归零 0」，与桶级口径（`b.quoted>0 ? … : null`）不一致。PM 裁定：有持仓但该桶/顶层全缺价 → null；只有空持仓才允许 0。

**修复**（`src/server/exposures.ts`）：crossOk 分支前插入 `quotedRows.length === 0 → totalMarketValue=null, totalPnl=null`（有持仓零行可估值）；空持仓 0/0 不变；注释标注 O-1 口径与修复前行为。byCurrency 桶级本就 null（`quoted>0` 才给值），无需改——补用例锁死同口径。

**回归**（`tests/t09-exposures.test.ts` 新增 2 用例）：
- O-1a 有持仓+全缺价：顶层 null/null、CNY 桶 totalMarketValue=null/totalPnl=null、桶级 coverage {quoted:0,total:1}、顶层 coverage {quoted:0,expected:1}、ALL_QUOTES_MISSING gap、valuation.missingCodes 留痕（红：顶层 actual 0 !== null）；
- O-1b 空持仓：顶层 0/0（真实零语义，PM 唯一允许 0 的场景）、byCurrency 空集、coverage 0/0、valuation.allQuotesKnown=true（修复前即过，防修过头锁死）。

---

## 3. 全量复跑（基线 2510dc6，全部绿）

| 项 | 结果 | 证据 |
|---|---|---|
| 先红（TDD） | Node 30 用例 2 红（O-1a：0!==null；F3：t1_missing_reason=null）；F2 红由 Playwright 内容断言承载 | t09fix-red-node.log |
| tsc | 0 errors（TSC_OK） | 每步修复后均跑 |
| Node 全量 | **560 = 555 pass + 0 fail + 5 skip**（批1 基线 558 只增不减 ✓，+2 为本批新测；首跑 1 例 t03b socket flake 复跑消失，与改动无关） | t09fix-green-full.log |
| pytest 侧车 | **56 passed**（44.34s） | t09fix-pytest.log |
| Playwright 隔离库 | **ALL CHECKS PASSED ✓**（exit 0；新 F2-1 徽章断言通过：`cash badge: "现金未核" class=cash-badge unknown a09Status=UNKNOWN`；总市值 153,441.50 正常渲染） | t09fix-playwright.log |
| 生产库零写入 | SHA-256 before=after `3c943d05d83c9bf89a395f4181517b818100f7f7b56228bcff286dacb307ec64`；mtime 2026-12-17T16:44:31/1187840B 不变；uv=13 | t09fix-prod-before.txt / t09fix-prod-after.txt |

---

## 4. 改动清单（本批 file:line 概览）

| 文件 | 改动 |
|---|---|
| `src/server/exposures.ts` | O-1：汇总分支插入「有持仓+零行可估值 → null」（quotedRows.length===0 判定，注释标注 PM 裁定口径） |
| `src/server/signal-tracker.ts` | F3：缺价分支 update.run 11→13 实参（逐位注释），reason 映射 t1_missing_reason，t5 保持 null |
| `src/public/index.html` | F2：`#cash-status-badge` 独立元素（role=status，hidden 起步）+ `.cash-badge` unknown/verified CSS |
| `src/public/app.js` | F2：state.exposures + loadExposuresStatus() + renderCashStatusBadge()；meta 回归纯行情文案；init/refreshAll 挂载 |
| `scripts/verify-playwright.ts` | F2：F2-1 断言块（存在/可见/文案/class/meta 独立性/A09 数据源一致性） |
| `tests/t09-exposures.test.ts` | O-1 两用例（有持仓全缺价→null；空持仓→0） |
| `tests/signal-tracker.test.ts` | F3 缺价用例扩展（缺因落库+updated_at 前进+t5 null） |
| `scratch/evidence/t09fix-*` | 先红/绿全量/pytest/Playwright/生产库前后核验 |

---

## 5. 提交

- `79a180c` test(s1-t09): 先红——PM 终审 O-1 全缺价 null 口径+F3 缺价缺因落库（2 用例，基线 2510dc6）
- `fix(s1-t09): PM 终审三件修复——F2 独立现金未核徽章+F3 缺价分支 13 实参缺因落库+O-1 有持仓全缺价 null 口径`
- `docs(s1-t09): PM 终审修复报告+修复证据入 git`

---

## 6. 遗留与说明

- F2 数据源走 A09 `availableCash.status`；现金账本落地（T13/后续）后 status→VERIFIED+amount，徽章自动切已核态，前端无需再改。
- F3 语义保持 T10 原设计：缺价行保持 tracking、t5_missing_reason 不动（该分支只指认 T+1 信号价缺失，不代答 T+5 停牌/缺K线缺因——后者由市场日口径分支各自落库）。
- O-1 空仓 0/0 为「真实零语义」（无持仓是事实而非缺失）；`GET /api/positions` 行级 summary 口径（portfolio.ts）首轮已一致（全缺价→null），本批未改。
- Node 首跑出现 1 例 t03b socket 瞬时 flake（UND_ERR_SOCKET，干净树复测通过、带改动复测通过、全量复跑 0 fail），与本批改动无关，已记录。
