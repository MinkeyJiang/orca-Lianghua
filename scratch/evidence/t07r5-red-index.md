# S2-T07 Round 5 先红索引（PM 四轮复检 msg_ca4008125a89 两项 P0 残留）

先红日志：`t07r5-red-fixes.log`（10 用例：6 红 / 4 绿——4 绿为 store 语义前置、
trivial 破坏对照（修复前即绿：头校验本不覆盖非执行标的行的 payload）、live 兜底对照与
单标的零误伤锁，必须先绿才能证明红是「实现缺失」而非「夹具坏」）。红项与 QA 复现 1:1。

| # | 用例 | 先红表现 | 修复点 |
| --- | --- | --- | --- |
| R5-0a | store 前置：同快照两条 actual 冻结行（SH510300+SH510050），头 digest=整张清单摘要 | （前置，到位即绿） | —（store.ts 语义不变） |
| R5-1a | P0：多标的同快照执行 SH510300——不得误判 SNAPSHOT_DIGEST_MISMATCH | 头 digest ≠ 单标的行摘要复算 → 409 误判（QA 复现） | engine.ts：头 digest=全清单 pointInTimeQuery 复算（不过滤 domain/instrument） |
| R5-1b | P0：多标的同快照执行 SH510050 同样通过 | 同上 | 同上 |
| R5-1c | P0：多域快照（daily-kline+factor）单标的执行不误判 | 同上 | 同上 |
| R5-1d | 直接破坏：篡改非执行标的的载荷 → 执行标的仍必须拒绝 | 修复前即绿（trivial：原校验不覆盖非执行标的行）→ 头校验内补全清单逐行 digest_partial 复算后仍绿且变异必红 | engine.ts：全清单逐行 payload 级复算 |
| R5-2a | P0：payload_std=[]（冻结清单存在）→ fail-closed 不得 live | dataSource=live，degradedReason 谎称「快照无该标的冻结清单」 | engine.ts：UNAVAILABLE_AT_TIME 422（fail-closed） |
| R5-2b | P0：载荷不可解析（非法 JSON）→ 同样 fail-closed | 同上 | 同上 |
| R5-2c | P0：载荷全非法行（缺 close 数值）→ fail-closed | 同上 | 同上 |
| R5-2d | 对照：frozenItems.length===0 → 显式降级 live 保持 | （对照，到位即绿） | —（历史兜底语义保持） |
| R5-3a | 维持锁：单标的 actual 快照（round-3/4 夹具）执行照常 frozen | （维持锁，修复后即绿） | —（口径修复零误伤） |

## Round 5 破坏变异（均先红 → 还原 → 绿）

| # | 变异 | 红日志 | 红 | 还原 |
| --- | --- | --- | --- | --- |
| ① | 头 digest 复算退回单标的过滤口径 | t07r5-break-multisnap-digest.log | 3（R5-1a/b/c） | 10/10 |
| ② | 空载荷 fail-closed 分支永假（回退 live） | t07r5-break-empty-payload-live.log | 3（R5-2a/b/c） | 10/10 |

## Round 5 全量绿
- Node：635 tests / 630 pass / 0 fail / 5 skip（t07r5-green-full.log；round4 625/620 → 只增不减）
- tsc 0 错；r3+r4 回归 19/19；pytest 56 passed（t07r5-pytest.txt）；
  Playwright ALL CHECKS PASSED（t07r5-playwright.log）；
  v16 drill RESULT=PASS 24 checks（t07r5-rollback-drill.log）；
  生产库 sha256 6cdb9bf5…980ffc 前后一致（零写入）。
