# 回测口径与费率常量 backtest-defaults（contract-v1 附册）

> 状态：定稿（PM 与首席官口径，2026-12-17）。本批只落**常量 + 文档 + 单测**；引擎接线排 Q3。
> 常量唯一来源：`src/server/quant/backtestDefaults.ts`（引擎 Q3 接线时必须 import 本文件，不得再写死）。

## 1. 资金与费率

| 常量 | 值 | 说明 |
|------|----|------|
| `INITIAL_CAPITAL` | 10000 元 | 回测初始资金 |
| `STOCK_COMMISSION_RATE` | 0.00025（万 2.5） | 股票单边佣金率 |
| `STOCK_MIN_COMMISSION` | 5 元 | 股票单笔最低佣金 |
| `STAMP_TAX_RATE` | 0.0005（万 5） | **仅股票卖出**收取；ETF 恒为 0 |
| `ETF_FEE_RATE` | 0 | ETF 免佣金、免印花税（现有 backtest.ts ①口径一致） |
| `SLIPPAGE_RATE` | 0.002（0.2%） | 单边滑点（买贵/卖便宜各 0.2%） |

## 2. 交易制度

| 常量 | 值 | 说明 |
|------|----|------|
| `ENFORCE_T1` | true | **T+1 强制**：买入当日不可卖出 |
| `T0_WHITELIST` | 见 `src/shared/rules.ts` | T+0 白名单：511/513/518 系 ETF（债券/货币/黄金/跨境），与存量 T0_WHITELIST 同源 |
| `LOT_SIZE` | 100 股 | 整手交易；**1 手成仓校验不过=信号丢弃并记录**（不部分成交、不凑手） |
| `STOCK_BUY_MIN` | 200 股 | A 股非 ETF 首笔买入最小 200 股（存量口径保留） |

## 3. 仓位与频率

| 常量 | 值 | 说明 |
|------|----|------|
| `SINGLE_POSITION_PCT` | 0.25（25%） | 默认单票仓位上限（新买入使用权益比例） |
| `SINGLE_POSITION_PCT_COMPARE` | 0.50（50%） | 对比档，参数化供对照回测（`positionPct` 传入即生效） |
| `MAX_MONTHLY_TRADES` | 8 次/月 | 月交易次数上限（**可配置**：引擎接线时映射 risk_rules `max_monthly_trades.params.limit`）。**计数口径（首席官复核补充，风控表 R2.4）：按「买入回合」计，非买卖总笔数**——一笔买入→全部平仓为一个回合，部分减仓不新计；risk_rules 表的 `max_monthly_trades`（默认 limit=20）是买卖总笔数口径，与 R2.4 口径并行时**取更严**（两口径任一触顶即抑制新买入） |
| `MIN_LOT_EQUITY_CHECK` | true | 1 手成仓校验：可用资金买不起最小 1 手（或 200 股起）→ 信号丢弃 + 记录丢弃原因 |

## 4. 价格口径

| 常量 | 值 | 说明 |
|------|----|------|
| `DEFAULT_ADJUST` | `"qfq"` | 全链路前复权口径（均线/突破/止损/成交/权益统一 qfq） |
| `LOOKAHEAD_TOLERANCE` | 0 | **未来函数 0 容忍**：信号 T 日收盘判定、T+1 开盘成交（现有引擎语义，回归锁） |
| 涨跌停档 | 见 quant-contract-v1.md §6 | 股票/ETF 两张表分开；"涨跌停不可成交剔除"由消费方按 assetType 选表判定 |

## 5. 引擎接线（Q3）约束

1. 引擎不得另写一份默认值——一律 `import * as BD from "./quant/backtestDefaults.js"`。
2. 用户显式传参可覆盖默认（`positionPct` / `maxMonthlyTrades` 等），但 **T+1 / 未来函数 0 容忍 / 数据不虚造** 三条红线不可覆盖。
3. 信号丢弃（整手校验不过、月频超限、涨跌停不可成交）必须落可查询记录（Q3 定义存储位），不允许静默吞掉。
