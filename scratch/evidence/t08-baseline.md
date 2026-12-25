# S2-T08 验证框架 · 开工基线记录

- 开工时间：2026-12-25 10:00 (+08:00)
- 基线 main@5cd46f9（tag s2-t07-merged，uv=16）✓（git log -1 = 5cd46f9）
- 分支：feat/s2-t08（自 main@5cd46f9 新建）✓
- W3 协议冻结口径 d3550ea 可达 ✓（MinkeyJiang/w3-research-protocol = d3550ea，git cat-file -t = commit）
- W2.6 fixture（PM 修正口径）：docs/quant/fixtures/w2.6-runs.json
  - 引入 commit main@065f074（已验 main 祖先：git merge-base --is-ancestor 通过）
  - sha256 = 3c83bbeffad0b1ff1f5584d8bb3e657aa59b761acecaf8b9347702281d65934c ✓（开工验一致）

## PM 复检修正（msg_cdeffe9171c8，2026-12-25 10:01）——已确认按修正口径执行

1) W2.6 fixture：只读 docs/quant/fixtures/w2.6-runs.json（main@065f074，hash 已验一致）；
   不得自行替换、不得另找副本（tests/ 下不落 fixture 拷贝）；测试直接读该路径并断言 hash。
2) protocol 表冻结强化：DB 级触发器 UPDATE 与 DELETE 均拒绝（RAISE ABORT）+ 防「DELETE 后
   重插」绕过（重插同 id/同 version_tag 行必须同样被拒或与冻结行冲突）。
   破坏测试必须含直接 SQL 三连（均直接 SQL 证明，非业务 helper）：
   - 直接 UPDATE protocol 冻结行 → 必红
   - 直接 DELETE protocol 冻结行 → 必红
   - DELETE 后重插同 id/同 version_tag 行 → 必红

## 全量基线（开工时复测）

- Node：tests 635 / pass 630 / fail 0 / skipped 5（task-88 日志，基线一致）
- tsc --noEmit：0 错误
- pytest（sidewinder/akshare-sidecar/.venv）：基线 56 passed（T07 证据 t07-pytest.txt 同数）
- Playwright：`pnpm verify:playwright`（交付前复跑）
- 生产库 SHA-256 开工：
  - data/dashboard.db = 6cdb9bf56d19f8c3346acbc30181a21d8dfe899bab22c2e7d1c2812836980ffc
  - data/crinoid.db   = e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
  - （crinoid.db 为 0 字节空文件，e3b0c4… 为空文件 SHA-256）

## 唯一口径源锚点

- 协议文档：git show d3550ea:docs/quant/w3-research-protocol.md（v1.0 冻结，§5a 对照组三重校验，§6 判定口径）
- 14 只清单：协议 §4（宽基6=510300/510050/510310/159901/159919/159922；行业8=512690/512800/512480/512170/512760/512000/159928/159995）——代码禁硬编码，运行时只读 docs/quant/w3-universe.json（尚未交付，fail-closed 先行）
- 11 桶映射唯一权威：docs/quant/w2.5-expanded-backtest.md §4.1 表（宽基4：沪深300/上证50/深证100/中证500；行业7：酒/银行/半导体/医疗/芯片/券商/消费）——同样只读 w3-universe.json，禁硬编码
- 成本：etf-w3 主口径（0/0/0.002）；etf-w3-cost2x=0/0/0.004 与压力档 0.006 均 INSERT 新 cost_rule 行（append-only 触发器已存在）
