# S1-T11 修复报告：PM 复检批2 两处修复（任务 task_82ed893a49e8 / ctx_1b253accdb60）

基线：`integration/s1-batch1@677527d`（tag s1-batch12-integrated，含 T11 合入 bb16ea6）。
先红证据：`scratch/evidence/t11fix-red-node.log`（13 用例 2 红：LS-1 null!==历史、LS-2 resetLastSuccess 缺失；CONTENT 断言红由 Playwright 内容检查承载）。

## 修复① workspace.html 渲染数据断裂（卡片恒空）

- 根因：`card(m)/body(m)` 只消费 moduleState 行（name/state/lastSuccessAt/degradedReason/timedOut）；模块数据在 `body.data.modules[m.name]`，从未传入——每张卡片只有状态/原因，内容恒空。
- 修复（前端合并方案）：`card(m, payload)` + `body(name, d)` 双参；load() 渲染时 `ms.map((m) => card(m, mods[m.name]))`，mods=`body.data.modules`。保持 data=null 时不渲染（缺数据不画假线语义不变）。
- C11 场景覆盖（ok 模块必须渲染内容）：verify-playwright workspace 段新增断言——种子自选（SZ000651，脚本头部既有 POST /api/watchlist）使 watchlist ok，断言卡片 `.ws-body` 渲染出 `SZ000651` 行；渲染断裂即红（旧实现下此断言红：卡片无内容）。

## 修复② lastSuccessAt 与 07 A11 契约不符（请求级 ≠ 模块维度历史）

- 根因：buildWorkspace 每次新建请求级 `lastSuccess Map`——成功只活在本次请求，失败时取不到历史成功时间；注释说「历史成功保留」但行为不满足。
- 修复（进程级持久化口径）：模块级 `lastSuccessAtMap`（Map 常驻）——成功时 `set(name, at)` 更新、失败/超时时 `get(name) ?? null` 保留历史值；`runModule` 移除请求级 Map 参数。**重启后 lastSuccessAt 重置属已知限制，S2 改进（持久化到 preferences/source_check_log）**；`resetLastSuccess()` 导出供测试隔离。
- 跨请求测试（先红后绿）：T11 LS-1——第一次 buildWorkspace spotRank 成功记 `2026-12-24T10:00:00.000Z`；第二次（独立调用）注入失败 → 断言 lastSuccessAt 仍为历史值（红：实际 null）；第三次恢复成功 → 更新为新时刻。LS-2：resetLastSuccess 存在且重置后 lastSuccessAt 契约字段仍在。

## 全量复跑（integration/s1-batch1 分支，全部绿）

| 项 | 结果 | 证据 |
|---|------|------|
| 先红（TDD） | Node 13 用例 2 红（LS-1/LS-2）；内容断裂红由 Playwright 断言承载 | t11fix-red-node.log |
| tsc | 0 errors（TSC_OK） | t11fix-playwright.log 首行 |
| Node 全量 | **558 = 553 pass + 5 skip，0 fail**（基线 554 → only-increase ✓，新增 CONTENT-1/2+LS-1/2 四用例） | t11fix-green-full.log |
| pytest 侧车 | **56 passed**（44.60s，与基线一致） | t11fix-pytest.log |
| Playwright 隔离库 | **ALL CHECKS PASSED ✓**（含新「ok 模块必须渲染内容」断言 + 原状态/观察入口/密度持久化/360px 窄屏/focus-visible） | t11fix-playwright.log + shots/workspace*.png |
| 生产库零写入 | SHA before=after `3c943d05d83c9bf89a395f4181517b818100f7f7b56228bcff286dacb307ec64`（PROD_UNCHANGED） | t11fix-prod-before.txt / t11fix-prod-after.txt |

## 提交

- `fix(s1-t11): PM复检批2两处修复——前端合并 modules 载荷渲染内容+lastSuccessAt 进程级历史保留（LS-1/LS-2+CONTENT-1/2 先红后绿）`
- `docs(s1-t11): 修复报告+修复证据入 git`

## 遗留

- 进程重启后 lastSuccessAt 归零（S2 改进：持久化）；
- workspace 语义/降级规则未动（仅渲染数据源与记账口径两处修复）。
