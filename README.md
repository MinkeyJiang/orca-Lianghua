# 个人股票看板 v1.1（持仓 + 行情 + 风控 + 回测）

本地个人股票看板：手动录入持仓，实时行情展示，日K线落库（为 v2 回测打基础）。
行情数据来自 npm 包 [stock-api](https://github.com/zhangxiangliang/stock-api)，
默认 `stocks.auto`（腾讯 → 新浪 → 东财自动兜底），支持 A股（SH/SZ）、港股（HK）、美股（US）。
v1.1 新增：**风控信号**（交易纪律体检）与**策略回测**（均线金叉死叉 / 突破新高），规则源自 2026-08 起的实盘教训。

## 怎么启动

```shell
pnpm install        # 安装依赖
pnpm seed           # （可选）写入 3 条示例持仓 + 3 条自选
pnpm dev            # 开发模式（watch），默认 http://localhost:3000
# 或
pnpm dev:once       # 不带 watch 直接启动
PORT=3456 pnpm dev  # 自定义端口
```

打开 `http://localhost:3000` 即是看板（中文 UI）。

## 数据存哪里

本地 SQLite，默认路径 `data/dashboard.db`（WAL 模式），共 3 张表：

| 表 | 用途 |
| --- | --- |
| `positions` | 持仓（代码、数量、成本价、买入日期、备注） |
| `watchlist` | 自选/关注 |
| `kline_day` | 日K历史，主键 `(code, date)`，增量 upsert，服务 v2 回测 |

数据目录可通过 `git` 忽略（已在 `.gitignore`）。查看数据：

```shell
sqlite3 data/dashboard.db "SELECT code, quantity, cost_price FROM positions;"
```

## 风控信号（交易纪律）

页面上的「风控信号」卡片对每条持仓做自动体检，规则固化在 `src/shared/rules.ts`：

| 规则 | 内容 | 适用范围 |
| --- | --- | --- |
| 止损阶梯 | 浮亏 -3% 减30% → -5% 减50% → -8% 清仓（取已越过最严重档） | 全部 |
| 止盈阶梯 | 浮盈 +8% 减半 → +15% 清仓 | 全部 |
| 单票仓位 | 占总市值 > 50% 告警 | 全部 |
| 整数手 | 数量必须是 100 的整数倍 | 仅 A股/ETF（SH/SZ） |
| T+1 | 当日买入不可卖出 | 仅 A股/ETF（SH/SZ） |
| 禁买板块 | 创业板(30) / 科创板(68) 个股不可买入（ETF 不受限） | A股 |

## 策略回测

页面上的「策略回测」卡片，输入代码即可跑（先自动同步最近 250 根日K）：

```shell
curl -X POST http://localhost:3000/api/backtest \
  -H 'Content-Type: application/json' \
  -d '{"code":"SH510500","strategy":"ma_cross","initialCapital":100000,"count":250}'
```

- `strategy` 可选 `ma_cross`（MA5/20 金叉买入、死叉清仓）或 `breakout`（突破 20 日新高买入、跌破 MA20 清仓）
- 信号 T 日收盘确认、T+1 开盘成交（无未来函数）；止损/止盈阶梯每日收盘检查、次日开盘执行
- 整数手撮合；含佣金（万 2.5、最低 5 元）与卖出印花税（万 5）
- 输出总收益率、最大回撤、买入持有对比、胜率与权益曲线

## 持仓录入格式

通过页面右上角「＋ 添加持仓」录入，或直接调 API：

```shell
curl -X POST http://localhost:3000/api/positions \
  -H 'Content-Type: application/json' \
  -d '{"code":"SH510500","quantity":10000,"costPrice":6.2,"buyDate":"2026-09-10"}'
```

字段说明：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `code` | 是 | 股票代码，支持自动补前缀（见下） |
| `quantity` | 是 | 持有数量（>0） |
| `costPrice` | 是 | 每股成本价 |
| `buyDate` | 否 | 买入日期 `YYYY-MM-DD` |
| `name` | 否 | 名称，留空会从行情自动回填 |
| `note` | 否 | 备注 |

**代码格式**（大小写不敏感，前缀可省略自动推断）：

- A股：`SH510500`、`SZ000651`，或裸 6 位数字 `510500`（5/6/9 开头归沪，其余归深）
- 港股：`HK00700`，或裸 `700`（自动补齐 5 位）
- 美股：`USAAPL`、`US.AAPL`，或裸 `AAPL`（1-6 位字母；BRK 类可写 `US.BRK.B`）

## 其他 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/positions` | 持仓 + 实时行情 + 汇总（总市值/总盈亏/仓位占比） |
| POST/PUT/DELETE | `/api/positions[/:id]` | 持仓增删改 |
| GET/POST/DELETE | `/api/watchlist` | 自选增删 |
| GET | `/api/quotes?codes=SH510500,HK00700` | 批量实时行情 |
| GET | `/api/klines/SH510500?count=120` | 日K（上游拉取 + 增量落库 + 返回库内全量） |
| GET | `/api/search?key=腾讯` | 股票搜索（用于添加自选） |
| GET | `/api/health` | 健康检查 |

## 看板功能

- **持仓表**：现价、市值、成本、浮动盈亏（金额 + %）、仓位占比；底部汇总总市值、总成本、总盈亏。
- **自选/行情列表**：涨跌幅、高 low 昨收，可搜索添加关注。
- **日K线图**：点任意代码查看，60/120/250 日切换，每次打开增量同步 SQLite。
- **刷新**：右上「⟳ 手动刷新」；盘中（A股时段 + 美股时段，按本机时区估算）每 30s 自动刷新，休市自动暂停。

## 开发

```shell
pnpm typecheck          # tsc --noEmit
pnpm test               # node:test 单测（17 个，离线跑）
pnpm build              # 产出 dist/
pnpm verify:playwright  # 起真实服务 + Playwright 截图断言（需先 pnpm exec playwright install chromium）
```

> 注：本机 3000 端口若被占用（如 OrbStack），换 `PORT=3456 pnpm dev`。

## 范围外（v2 再做）

韩国股市、策略推荐、回测。持仓全部人工录入，不接券商 API，不做 CSV 导入。
