# 冻结回归 fixture（W2.6 十组）

本目录存放**已验收结果的快照**，供 S2/T08 独立验收使用：平台交付脚本复跑后与快照逐字段比对。快照是**数据基准**，不是代码——它的作用是暴露平台实现与已验收结果之间的偏差。

## w2.6-runs.json

- 来源：`scripts/quant/w2-6-q2-empirical.ts`（提交 `53d1628`）在本地 v8 库（`data/dashboard.db`）+ 侧车 `127.0.0.1:3460` 上的一次完整运行输出，原文件为 `scratch/w26-runs.json`（gitignored，故此处为唯一版本化副本）
- 冻结日：2026-12-18
- 窗口：每只止于 `2026-12-17` 的 1600 根（510300/510050/510500/512500 起 2020-05-18；512480 起 2020-05-15）
- sha256：`3c83bbeffad0b1ff1f5584d8bb3e657aa59b761acecaf8b9347702281d65934c`
- 结构：`runs`（10 组 = 5 只 × 2 策略）、`adv`（5 只 ADV20 估算）、`metas`（19 只 meta 采集）、`dataState`、`probe`（本轮为空）

每组 `runs[i]` 锁定字段（T08 比对口径）：

| 字段 | 含义 |
|---|---|
| `code` / `strategy` | 主键（`SH510300` × `turtle_n20_n55` / `ma_volume`） |
| `finalEquity` / `totalReturnPct` / `buyHoldReturnPct` | 终值、总收益、买入持有 |
| `maxDrawdownPct` / `winRatePct` / `closedRounds` / `tradeCount` | 回撤、胜率、完整回合、成交笔数 |
| `monthly.geoPct` / `monthly.arithPct` / `monthly.p10|p50|p90` / `monthly.winMonthPct` | 月频口径（双判定用 `geoPct`） |
| `fees.total` / `fees.pctOfCapital` | 费用（ETF 三费 0，全为滑点） |
| `frequency.maxMonthlyBuys` / `frequency.maxMonthlyTrades` | 月频上限触顶探测 |
| `checks` | T+1、整手、夹取、单票预算等验收项 |
| `buyDates` | 买点日期序列——比数值更硬的比对锚 |
| `flags` | 降级标注（`engine_exit_ma_only` 等） |
| `prev` / `delta` | 与 W2.5 的逐组差（`prev` 为 W2.5 值，仅作回归证据，不属 T08 比对范围） |

## 比对规则（T08 验收用）

1. 平台脚本在**同一数据快照**（v8 库 + 侧车）上复跑，输出需覆盖上表字段；
2. 数值按报告显示精度比对（`totalReturnPct` 等 2 位小数），`buyDates` 精确比对；
3. 任一字段不一致 → **阻塞上报**：平台运行日志证明“平台脚本做了什么”，本 fixture 证明“已验收结果是什么”，两个事实原样交协调者裁决，不接受自行改口径或改 fixture；
4. 本 fixture 与 `scripts/quant/w2-6-q2-empirical.ts` 不进入 T08 验收链的工具集合——验收文本的结论性判断只引平台交付物与平台运行日志。

## 复现校验

```sh
shasum -a 256 docs/quant/fixtures/w2.6-runs.json   # 须等于上列 sha256
```
