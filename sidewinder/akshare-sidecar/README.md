# akshare-sidecar

Python FastAPI 侧车服务（v2 阶段1 批1b）。只读数据代理：所有接口仅“取数 + 清洗 + 返回
JSON”，**绝不写库、绝不虚构数据**。上游（东方财富 via akshare）失败时降级返回
`{ok:false, degraded:true, reason}`。

## 环境要求

- **Python ≥ 3.10**（akshare 1.18.x 官方要求）。**但实测 Python 3.9.6 也可以装通并跑通**
  （所有依赖均有 cp39 wheel：pandas 2.2.3 / pydantic_core / curl_cffi / lxml / mini_racer），
  本Worker即用系统 python 3.9.6 建的 venv 完成全部自测（见文末自测记录）。
- 若 3.9 安装失败，请先安装新版 Python（`brew install python@3.12`），再用 `python3.12`
  建 venv。

## 快速开始

```bash
cd sidewinder/akshare-sidecar

# 1. 创建 venv（实测 python3.9 可用；若安装失败请改用 python3.10+，如 python3.12）
python3 -m venv .venv

# 2. 安装依赖（requirements.txt 锁定 akshare==1.18.88）
.venv/bin/pip install -r requirements.txt

# 3. 启动服务（监听 127.0.0.1:3460）
.venv/bin/uvicorn app:app --host 127.0.0.1 --port 3460
```

## 接口

所有业务接口粒度为**单日**，`date` 必填，格式 `YYYYMMDD`。

| 方法 | 路径 | 说明 | 上游函数 |
|------|------|------|----------|
| GET | `/health` | 健康检查（含 akshare 版本） | - |
| GET | `/limit-pool?date=YYYYMMDD` | 涨停池 | `stock_zt_pool_em` |
| GET | `/limit-height?date=YYYYMMDD` | 连板高度分布 | `stock_zt_pool_em`（派生） |
| GET | `/break-rate?date=YYYYMMDD` | 炸板率 | `stock_zt_pool_zbgc_em` + `stock_zt_pool_em` |
| GET | `/theme-map?date=YYYYMMDD` | 题材/行业板块 | `stock_board_industry_name_em` |
| GET | `/stock-meta?date=YYYYMMDD` | 全市场股票元数据（批2c；date 可选） | `stock_info_sh_name_code` + `stock_info_sz_name_code` + `stock_info_bj_name_code`（失败回退 `stock_info_a_code_name`） |
| GET | `/trade-dates?date=YYYYMMDD` | 交易日历（批2c 可选加分；date 为可选上界） | `tool_trade_date_hist_sina` |
| GET | `/spot` | 全市场实时现价快照（批2e N3；无 date 参数，15s 结果缓存 + 单飞） | `stock_zh_a_spot_em` |

`/spot` 返回 `{ count, stocks: [{ code, name, price, pct_chg, volume, amount }] }`：
code 为带交易所前缀的规范码（复用 `_normalize_code`）；这是全市场现价快照（实时盘口，
非单日接口），因此无 date 参数。上游快照较重（5000+ 行），侧车做 **15s 结果缓存 +
单飞（single-flight）**：TTL 内直接回缓存；并发请求在途时共享同一次上游调用，防打爆东财。
其余响应结构/超时/重试/线程锁约定与既有接口一致。

`/stock-meta` 返回 `{ count, stocks: [{ code, name, list_date, is_st }] }`：
code 为带交易所前缀的规范码（SH/SZ/BJ + 6位，按代码字典序排序）；list_date 统一
`YYYY-MM-DD`（上交所/深交所/北交所明细接口均可取到上市日；全部失败时回退
`stock_info_a_code_name`，该接口无上市日，list_date 为 null）；is_st 由名称含
"ST" 判定（0/1）。响应结构与四接口统一（`{ok,data,schema_version,fetched_at}`
/ 降级 `{ok:false,degraded,reason}`）；超时+重试1次+线程锁同既有约定。

### 响应结构

成功：

```json
{
  "ok": true,
  "data": { "...": "见各接口" },
  "schema_version": 1,
  "fetched_at": "2026-12-16T10:52:33+00:00"
}
```

失败 / 上游不可用（HTTP 503；date 非法为 HTTP 400；date 缺失为 FastAPI 422）：

```json
{
  "ok": false,
  "degraded": true,
  "reason": "upstream akshare failed: ...",
  "schema_version": 1,
  "fetched_at": "2026-12-16T10:52:33+00:00"
}
```

### `schema_version` 含义

`schema_version` 标记**响应 data 结构的版本**。当前恒为 `1`。将来如果 data
字段增删/改名/语义变化，会升到 `2`，消费方应按版本号做兼容判断，而不是按字段猜测。

## 可靠性

- 每次 akshare 调用带**超时**（默认 25s，`AK_TIMEOUT` 常量）+ **失败重试一次**
  （`AK_RETRIES = 1`），重试间隔 0.5s。
- akshare 调用被全局锁串行化（其内部 session 非线程安全）。
- 清洗层把 NaN/inf 转为 `null`，时间戳转 ISO 字符串，保证响应是合法 JSON。

## 测试

```bash
cd sidewinder/akshare-sidecar
.venv/bin/pytest -v
```

- 单测全部 **mock 掉 akshare 函数**（在 `app.ak` 引用上 monkeypatch），
  不打真实网络，不 mock 我们自己的代码。
- `scripts/smoke.py` 是**手动**真实网络冒烟脚本，**不进 CI**：

```bash
.venv/bin/python scripts/smoke.py            # 自动探测最近一个工作日
.venv/bin/python scripts/smoke.py 20261215   # 指定日期
```

## 自测记录（2026-12-16，本机 macOS arm64）

- 分支：`feat/akshare-sidecar`（基线 main@d674860）
- venv：系统 **Python 3.9.6** + akshare==1.18.88（全部依赖有 cp39 wheel，安装成功）
- pytest：**41 passed**（`pytest -v`，全 mock，无真实网络；批2e新增 /spot 用例后 35→41）
- smoke（`scripts/smoke.py`，真实网络，date=20261216）：**4/6 OK**
  - OK `stock_zt_pool_em`：32 行（涨停池真实数据）
  - OK `stock_zt_pool_zbgc_em`：21 行（炸板池真实数据）
  - OK 连板高度派生：max_height=3，分布 {1:27, 2:4, 3:1}
  - OK 炸板率派生：break=21 / limit=32 → 0.3962
  - FAIL `stock_board_industry_name_em`（theme-map 上游）：
    `ConnectionError(ProtocolError('Connection aborted.', RemoteDisconnected('Remote end closed connection without response')))`
    —— 该接口走的 `*.push2.eastmoney.com/api/qt/clist/get` 路径在本网络被服务端
    直接断开（curl 与 python 均空回复；同域名其它路径如 `ulist.np/get` 正常 200，
    疑似 WAF/TLS 指纹拦截），**非本服务代码问题**；接口层已按约定降级
    `{ok:false,degraded:true,reason}`。更换网络/出口后应可恢复。
