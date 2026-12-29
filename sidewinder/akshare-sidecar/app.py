"""AkShare Python sidecar service (v2 phase-1 batch-1b).

Single-file FastAPI app. Read-only data proxy: every endpoint takes a
required trading date (YYYYMMDD), calls the real akshare library over the
network, cleans the result and returns JSON. This service never writes to
the database and never fabricates data: if the upstream call fails the
endpoint degrades gracefully with {ok: false, degraded: true, reason}.

Run:  .venv/bin/uvicorn app:app --host 127.0.0.1 --port 3460
"""

from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from typing import Any, Callable, Dict, List, Optional, Tuple

import pandas as pd
import requests
from fastapi import FastAPI, Query
from fastapi.responses import JSONResponse

import akshare as ak

app = FastAPI(title="akshare-sidecar", version="1.0.0")

logger = logging.getLogger("akshare-sidecar")
logging.basicConfig(level=logging.INFO)

SCHEMA_VERSION = 1

# ---------------------------------------------------------------------------
# Tunables (kept as module constants; smoke.py may monkeypatch AK_TIMEOUT to
# shorten hangs when probing the real network).
# ---------------------------------------------------------------------------
AK_TIMEOUT = 25.0  # seconds, applied per upstream call
AK_RETRIES = 1     # retry once on failure, as specified

# Lock: akshare's em pool endpoints share module-level session state that is
# not guaranteed thread-safe; serialize upstream calls.
_AK_LOCK = threading.Lock()


# ---------------------------------------------------------------------------
# Response helpers
# ---------------------------------------------------------------------------

def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def ok_response(data: Any) -> Dict[str, Any]:
    return {
        "ok": True,
        "data": data,
        "schema_version": SCHEMA_VERSION,
        "fetched_at": _now_iso(),
    }


def degraded_response(reason: str, status_code: int = 503) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={
            "ok": False,
            "degraded": True,
            "reason": reason,
            "schema_version": SCHEMA_VERSION,
            "fetched_at": _now_iso(),
        },
    )


# ---------------------------------------------------------------------------
# Date validation
# ---------------------------------------------------------------------------

def _validate_date(date: str) -> Optional[JSONResponse]:
    """Return an error JSONResponse if `date` is not a plausible YYYYMMDD."""
    if not date or len(date) != 8 or not date.isdigit():
        return degraded_response(
            f"invalid date param, expected YYYYMMDD, got: {date!r}", 400
        )
    try:
        datetime.strptime(date, "%Y%m%d")
    except ValueError:
        return degraded_response(
            f"invalid date param, not a real calendar date: {date!r}", 400
        )
    return None


# ---------------------------------------------------------------------------
# Upstream call with timeout, serialization and one retry
# ---------------------------------------------------------------------------

class _TimeoutResult:
    __slots__ = ("value", "error", "timed_out")

    def __init__(self) -> None:
        self.value: Any = None
        self.error: Optional[BaseException] = None
        self.timed_out: bool = False


def _call_with_timeout(fn: Callable[[], Any], timeout: float) -> _TimeoutResult:
    result = _TimeoutResult()

    def runner() -> None:
        try:
            result.value = fn()
        except BaseException as exc:  # noqa: BLE001 - surfaced to caller
            result.error = exc

    worker = threading.Thread(target=runner, daemon=True)
    worker.start()
    worker.join(timeout)
    if worker.is_alive():
        result.timed_out = True
    return result


def _call_akshare(fn: Callable[[], Any]) -> Any:
    """Call an akshare function under the lock with timeout + 1 retry.

    Raises the last exception (or a TimeoutError) after exhausting retries;
    endpoints translate that into a degraded response.
    """
    last_error: BaseException = RuntimeError("akshare call failed")
    for attempt in range(AK_RETRIES + 1):  # initial try + AK_RETRIES retries
        if attempt:
            time.sleep(0.5)
        with _AK_LOCK:
            res = _call_with_timeout(fn, AK_TIMEOUT)
        if res.timed_out:
            last_error = TimeoutError(
                f"akshare call timed out after {AK_TIMEOUT:.0f}s"
            )
            continue
        if res.error is not None:
            last_error = res.error
            continue
        return res.value
    raise last_error


# ---------------------------------------------------------------------------
# Cleaning helpers
# ---------------------------------------------------------------------------

def _clean_records(df: pd.DataFrame, max_rows: Optional[int] = None) -> List[Dict[str, Any]]:
    """DataFrame -> list of plain-JSON dicts with NaN/inf neutralised."""
    if df is None or len(df) == 0:
        return []
    out: List[Dict[str, Any]] = []
    for record in df.to_dict(orient="records"):
        clean: Dict[str, Any] = {}
        for key, value in record.items():
            clean[str(key)] = _clean_value(value)
        out.append(clean)
    if max_rows is not None:
        out = out[:max_rows]
    return out


def _clean_value(value: Any) -> Any:
    if value is None:
        return None
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    if isinstance(value, (bool, str)):
        return value
    if isinstance(value, (pd.Timestamp, datetime)):
        return value.isoformat()
    try:
        import math

        if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
            return None
    except Exception:  # noqa: BLE001 - defensive, never fail cleaning
        pass
    if hasattr(value, "item"):
        try:
            return value.item()
        except Exception:  # noqa: BLE001
            pass
    return value


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

@app.get("/health")
def health() -> Dict[str, Any]:
    return {
        "ok": True,
        "data": {
            "service": "akshare-sidecar",
            "status": "healthy",
            "akshare_version": getattr(ak, "__version__", "unknown"),
        },
        "schema_version": SCHEMA_VERSION,
        "fetched_at": _now_iso(),
    }


@app.get("/limit-pool")
def limit_pool(date: str = Query(..., description="Trading date, YYYYMMDD")):
    err = _validate_date(date)
    if err:
        return err
    try:
        df = _call_akshare(lambda: ak.stock_zt_pool_em(date=date))
    except Exception as exc:  # noqa: BLE001 - degrade, never 500 on upstream
        return degraded_response(f"upstream akshare failed: {exc}")
    return ok_response(
        {
            "date": date,
            "count": 0 if df is None else int(len(df)),
            "stocks": _clean_records(df),
        }
    )


@app.get("/limit-height")
def limit_height(date: str = Query(..., description="Trading date, YYYYMMDD")):
    err = _validate_date(date)
    if err:
        return err
    try:
        df = _call_akshare(lambda: ak.stock_zt_pool_em(date=date))
    except Exception as exc:  # noqa: BLE001
        return degraded_response(f"upstream akshare failed: {exc}")
    data = _compute_limit_height(df, date)
    return ok_response(data)


def _compute_limit_height(df: pd.DataFrame, date: str) -> Dict[str, Any]:
    """Derive consecutive limit-up height distribution from the pool frame."""
    if df is None or len(df) == 0:
        return {"date": date, "max_height": 0, "distribution": {}, "stocks": []}

    heights: List[Dict[str, Any]] = []
    dist: Dict[str, int] = {}
    for record in df.to_dict(orient="records"):
        raw = record.get("连板数")
        height = _to_int_or_one(raw)
        key = str(height)
        dist[key] = dist.get(key, 0) + 1
        heights.append(
            {
                "code": str(record.get("代码", "")),
                "name": _clean_value(record.get("名称")),
                "height": height,
            }
        )

    max_height = max((h["height"] for h in heights), default=0)
    distribution = {
        k: dist[k] for k in sorted(dist, key=lambda x: int(x))
    }
    return {
        "date": date,
        "max_height": max_height,
        "distribution": distribution,
        "stocks": heights,
    }


def _to_int_or_one(raw: Any) -> int:
    """连板数 semantics: 1 = first limit-up board. Coerce robustly."""
    cleaned = _clean_value(raw)
    if cleaned is None:
        return 1
    try:
        return max(1, int(cleaned))
    except (TypeError, ValueError):
        return 1


@app.get("/break-rate")
def break_rate(date: str = Query(..., description="Trading date, YYYYMMDD")):
    err = _validate_date(date)
    if err:
        return err
    try:
        df = _call_akshare(lambda: ak.stock_zt_pool_zbgc_em(date=date))
    except Exception as exc:  # noqa: BLE001
        return degraded_response(f"upstream akshare failed: {exc}")
    return ok_response(_compute_break_rate(df, date))


def _compute_break_rate(df: pd.DataFrame, date: str) -> Dict[str, Any]:
    """炸板率 = 炸板家数 / (涨停家数 + 炸板家数).

    Needs the limit-up pool too; computed here from two cleaned counts. If
    the limit pool call fails we still return the break count with the rate
    marked null rather than degrading the whole response.
    """
    break_count = 0 if df is None else int(len(df))
    zt_count: Optional[int] = None
    try:
        zt_df = _call_akshare(lambda: ak.stock_zt_pool_em(date=date))
        zt_count = 0 if zt_df is None else int(len(zt_df))
    except Exception as exc:  # noqa: BLE001 - secondary call failure is soft
        logger.warning("limit-pool call inside break-rate failed: %s", exc)

    if zt_count is None:
        rate = None
        reason = "limit pool unavailable, break rate not computable"
    elif (zt_count + break_count) == 0:
        rate = None
        reason = "no limit-up and no break stocks on this date"
    else:
        rate = round(break_count / (zt_count + break_count), 4)
        reason = None

    return {
        "date": date,
        "break_count": break_count,
        "limit_count": zt_count,
        "break_rate": rate,
        "reason": reason,
    }


@app.get("/theme-map")
def theme_map(date: str = Query(..., description="Trading date, YYYYMMDD")):
    err = _validate_date(date)
    if err:
        return err
    try:
        df = _call_akshare(lambda: ak.stock_board_industry_name_em())
    except Exception as exc:  # noqa: BLE001
        return degraded_response(f"upstream akshare failed: {exc}")
    return ok_response(_compute_theme_map(df))


# ---------------------------------------------------------------------------
# Stock metadata (batch 2c): full A-share market list + ST flags.
# Optional date param (defaults to today, unused by upstream but kept for
# interface uniformity with the other endpoints).
# ---------------------------------------------------------------------------

def _normalize_code(raw: Any) -> str:
    """6-digit raw exchange code -> prefixed SH/SZ/BJ code (meta universe form)."""
    text = str(raw or "").split(".")[0].strip()
    digits = "".join(ch for ch in text if ch.isdigit())
    if not digits:
        return ""
    digits = digits.zfill(6)
    if digits.startswith(("6", "5", "9")):
        return f"SH{digits}"
    if digits.startswith(("4", "8")):
        return f"BJ{digits}"
    return f"SZ{digits}"


def _to_list_date(raw: Any) -> Optional[str]:
    """Normalize various upstream date shapes to YYYY-MM-DD (None if absent)."""
    cleaned = _clean_value(raw)
    if cleaned is None:
        return None
    if isinstance(cleaned, datetime):
        return cleaned.date().isoformat()
    text = str(cleaned).strip()
    if not text:
        return None
    for fmt in ("%Y-%m-%d", "%Y%m%d", "%Y/%m/%d"):
        try:
            return datetime.strptime(text, fmt).date().isoformat()
        except ValueError:
            continue
    return None


def _compute_stock_meta(raw_rows: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Merge per-exchange frames into the unified meta universe.

    Input rows are pre-extracted dicts from stock_info_sh_name_code (main board
    A + STAR), stock_info_sz_name_code and stock_info_bj_name_code. Fields kept
    when available: code (prefixed), name, list_date, is_st.
    """
    stocks: List[Dict[str, Any]] = []
    seen = set()
    for record in raw_rows:
        code = _normalize_code(record.get("code"))
        if not code or code in seen:
            continue
        seen.add(code)
        name = _clean_value(record.get("name"))
        if isinstance(name, str):
            name = name.strip() or None
        else:
            name = None
        is_st = 1 if isinstance(name, str) and "ST" in name.upper() else 0
        stocks.append(
            {
                "code": code,
                "name": name,
                "list_date": _to_list_date(record.get("list_date")),
                "is_st": is_st,
            }
        )
    stocks.sort(key=lambda s: s["code"])
    return {"count": len(stocks), "stocks": stocks}


def _fetch_stock_meta_rows() -> List[Dict[str, Any]]:
    """Call akshare for the full A-share list (best effort per exchange)."""
    rows: List[Dict[str, Any]] = []

    # SH main board A + STAR market (has list_date)
    for symbol in ("主板A股", "科创板"):
        try:
            df = _call_akshare(lambda s=symbol: ak.stock_info_sh_name_code(symbol=s))
        except Exception as exc:  # noqa: BLE001 - per-exchange failure is soft
            logger.warning("stock_info_sh_name_code(%s) failed: %s", symbol, exc)
            continue
        if df is None or len(df) == 0:
            continue
        for record in df.to_dict(orient="records"):
            rows.append(
                {
                    "code": record.get("证券代码"),
                    "name": record.get("证券简称"),
                    "list_date": record.get("上市日期"),
                }
            )

    # SZ main board + ChiNext (has list_date)
    try:
        df = _call_akshare(lambda: ak.stock_info_sz_name_code(symbol="A股列表"))
    except Exception as exc:  # noqa: BLE001
        logger.warning("stock_info_sz_name_code failed: %s", exc)
        df = None
    if df is not None and len(df) > 0:
        for record in df.to_dict(orient="records"):
            rows.append(
                {
                    "code": record.get("A股代码"),
                    "name": record.get("A股简称"),
                    "list_date": record.get("A股上市日期"),
                }
            )

    # BSE (has list_date)
    try:
        df = _call_akshare(lambda: ak.stock_info_bj_name_code())
    except Exception as exc:  # noqa: BLE001
        logger.warning("stock_info_bj_name_code failed: %s", exc)
        df = None
    if df is not None and len(df) > 0:
        for record in df.to_dict(orient="records"):
            rows.append(
                {
                    "code": record.get("证券代码"),
                    "name": record.get("证券简称"),
                    "list_date": record.get("上市日期"),
                }
            )

    # Fallback: bare code+name list (no list_date) when all detail calls failed
    if not rows:
        try:
            df = _call_akshare(lambda: ak.stock_info_a_code_name())
        except Exception as exc:  # noqa: BLE001
            logger.warning("stock_info_a_code_name failed: %s", exc)
            df = None
        if df is not None and len(df) > 0:
            for record in df.to_dict(orient="records"):
                rows.append(
                    {
                        "code": record.get("code"),
                        "name": record.get("name"),
                        "list_date": None,
                    }
                )
    return rows


@app.get("/stock-meta")
def stock_meta(date: Optional[str] = Query(None, description="Optional date, YYYYMMDD (ignored upstream)")):
    if date is not None and date != "":
        err = _validate_date(date)
        if err:
            return err
    rows = _fetch_stock_meta_rows()
    if not rows:
        return degraded_response("upstream akshare failed: no stock meta rows returned")
    return ok_response(_compute_stock_meta(rows))


# ---------------------------------------------------------------------------
# ETF metadata (Q2 增补二，feat/quant-q2-registry)：场内 ETF 行（候选池补源）。
# 源：ak.fund_etf_category_sina(symbol="ETF基金") —— 行情快照，字段仅 代码/名称/
# OHLC/成交量额：name 可得，list_date 源无（落 NULL 不虚造），无费率/跟踪误差字段。
# 代码段白名单：SH51/56/58 + SZ15（场内 ETF）；16/18 开头 LOF/封闭式不入池（平台口径
# 与 stock-api 的 ETF 判定同段）。经 /stock-meta 读不到 ETF（上游接口全是个股接口），
# 故单设 /etf-meta 读端点；Node 侧按候选池白名单二次过滤后落 stock_meta。
# ---------------------------------------------------------------------------

# ETF 6 位代码段白名单（前缀判定）：SH 51/56/58、SZ 15；16/18（LOF/封基）不入池
ETF_CODE_SEGMENTS = ("51", "56", "58", "15")


def _fetch_etf_meta_rows() -> List[Dict[str, Any]]:
    """Call akshare for the exchange-traded ETF list (code+name; no list_date)."""
    try:
        df = _call_akshare(lambda: ak.fund_etf_category_sina(symbol="ETF基金"))
    except Exception as exc:  # noqa: BLE001 - upstream failure degrades at endpoint level
        logger.warning("fund_etf_category_sina failed: %s", exc)
        return []
    if df is None or len(df) == 0:
        return []
    rows: List[Dict[str, Any]] = []
    for record in df.to_dict(orient="records"):
        text = str(record.get("代码") or record.get("display_name") or "")
        digits = "".join(ch for ch in text if ch.isdigit()).zfill(6)
        # 6 位段白名单（51/56/58/15）：LOF（16/18）与开放式基金代码不入池
        if not digits.startswith(ETF_CODE_SEGMENTS):
            continue
        rows.append({"code": digits, "name": record.get("名称") or record.get("display_name"), "list_date": None})
    return rows


@app.get("/etf-meta")
def etf_meta(date: Optional[str] = Query(None, description="Optional date, YYYYMMDD (ignored upstream)")):
    if date is not None and date != "":
        err = _validate_date(date)
        if err:
            return err
    rows = _fetch_etf_meta_rows()
    if not rows:
        return degraded_response("upstream akshare failed: no etf meta rows returned")
    return ok_response(_compute_stock_meta(rows))


# ---------------------------------------------------------------------------
# Trade calendar (batch 2c optional): Sina trade-date history for holiday
# awareness. Optional date param (upper bound filter) for interface uniformity.
# ---------------------------------------------------------------------------

def _compute_trade_dates(df: pd.DataFrame, date: Optional[str]) -> Dict[str, Any]:
    """Normalize the trade calendar frame; optional date cuts at that day."""
    if df is None or len(df) == 0:
        return {"count": 0, "trade_dates": []}
    out: List[str] = []
    for record in df.to_dict(orient="records"):
        raw = record.get("trade_date")
        cleaned = _clean_value(raw)
        if isinstance(cleaned, datetime):
            iso = cleaned.date().isoformat()
        else:
            iso = _to_list_date(cleaned)
        if not iso:
            continue
        if date is not None and iso > f"{date[:4]}-{date[4:6]}-{date[6:]}".strip():
            continue
        out.append(iso)
    return {"count": len(out), "trade_dates": out}


@app.get("/trade-dates")
def trade_dates(date: Optional[str] = Query(None, description="Optional upper-bound date, YYYYMMDD")):
    if date is not None and date != "":
        err = _validate_date(date)
        if err:
            return err
    try:
        df = _call_akshare(lambda: ak.tool_trade_date_hist_sina())
    except Exception as exc:  # noqa: BLE001
        return degraded_response(f"upstream akshare failed: {exc}")
    return ok_response(_compute_trade_dates(df, date if date else None))


# ---------------------------------------------------------------------------
# Spot snapshot (batch 2e, N3): full-market realtime quote snapshot from
# Eastmoney (ak.stock_zh_a_spot_em). Heavy upstream call (~5000+ rows), so
# results are cached for SPOT_TTL seconds with single-flight: concurrent
# requests while a fetch is in progress share that in-flight call instead of
# hammering the upstream.
# ---------------------------------------------------------------------------

SPOT_TTL = 15.0  # seconds

_SPOT_CACHE: Dict[str, Any] = {"data": None, "ts": 0.0}
_SPOT_INFLIGHT: Optional[threading.Event] = None
_SPOT_INFLIGHT_LOCK = threading.Lock()


def _compute_spot(df: pd.DataFrame) -> Dict[str, Any]:
    """Normalize the full-market spot frame into prefixed-code stock rows."""
    stocks: List[Dict[str, Any]] = []
    if df is None or len(df) == 0:
        return {"count": 0, "stocks": []}
    for record in df.to_dict(orient="records"):
        code = _normalize_code(record.get("代码"))
        if not code:
            continue
        stocks.append(
            {
                "code": code,
                "name": _clean_value(record.get("名称")),
                "price": _clean_value(record.get("最新价")),
                "pct_chg": _clean_value(record.get("涨跌幅")),
                "volume": _clean_value(record.get("成交量")),
                "amount": _clean_value(record.get("成交额")),
            }
        )
    return {"count": len(stocks), "stocks": stocks}


# ---------------------------------------------------------------------------
# Spot backup sources (board-fe-2 §1-③): tencent qt.gtimg.cn / sina hq.sinajs.cn
# 批量行情按固定分片逐批拉（每批 60 只，BATCH 上限内），字段对齐 _compute_spot 输出：
# code=带前缀规范码, name, price, pct_chg, volume, amount。缺字段落 None 不虚构。
# 腾讯: v_sh600519="1~名称~600519~现价~昨收~今开~成交量(手)~外盘~内盘~ ... 涨跌~涨跌%~...
#   字段序（_split("~")，索引）：1=名称 3=现价 4=昨收 5=今开 6=成交量(手) 31=涨跌 32=涨跌%
#   37=成交额(万)；成交额单位万→元（×10000），成交量手→股（×100）。
# 新浪: hq_str_sh600519="名称,今开,昨收,现价,最高,最低,...,成交量(股),成交额(元),..."；
#   pct_chg 需现算（现价/昨收-1）×100，昨收为 0/缺时落 None（不虚构 0）。
# ---------------------------------------------------------------------------

SPOT_BACKUP_BATCH = 60  # per-request codes per batch（腾讯/新浪批量接口单批上限内）


def _backup_code_batches(codes: List[str]) -> List[List[str]]:
    return [codes[i : i + SPOT_BACKUP_BATCH] for i in range(0, len(codes), SPOT_BACKUP_BATCH)]


def _num_or_none(raw: Any) -> Optional[float]:
    value = _clean_value(raw)
    if value is None:
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if out == out and out not in (float("inf"), float("-inf")) else None  # noqa: PLR0124


def _fetch_spot_backup_universe() -> List[str]:
    """备用源的全市场代码清单：优先复用 stock_meta 同源接口（sina A 股代码表，
    非东财 clist，不受反爬影响）；失败时抛错（如实降级，不虚构宇宙）。
    """
    try:
        df = _call_akshare(lambda: ak.stock_info_a_code_name())
        if df is not None and len(df) > 0:
            codes: List[str] = []
            for record in df.to_dict(orient="records"):
                code = _normalize_code(record.get("code"))
                if code:
                    codes.append(code)
            if codes:
                return codes
    except Exception as exc:  # noqa: BLE001 - 清单失败原样上抛（降级 reason 如实可追溯）
        logger.warning("stock_info_a_code_name universe failed: %s", exc)
        raise RuntimeError(f"backup spot universe failed: {exc}") from exc
    raise RuntimeError("backup spot: no universe available (stock_info_a_code_name returned empty)")


def _tencent_symbol(code: str) -> Optional[str]:
    """SH600519 -> sh600519；SZ000651 -> sz000651；HK/US 不在备用源范围返回 None。"""
    if code.startswith("SH"):
        return f"sh{code[2:]}"
    if code.startswith("SZ"):
        return f"sz{code[2:]}"
    return None


def _parse_tencent_payload(text: str) -> Dict[str, Dict[str, Any]]:
    """Parse qt.gtimg.cn payload into {raw_code: fields_dict}.

    字段序（以 "~" 切分，腾讯 v_ 前缀行）：1=名称 3=现价 4=昨收 31=涨跌 32=涨跌%
    36=成交量(手) 37=成交额(万)。缺字段落 None（不虚构）。
    """
    out: Dict[str, Dict[str, Any]] = {}
    for line in text.split(";"):
        line = line.strip()
        if not line or "=" not in line:
            continue
        head, _, payload = line.partition("=")
        raw_code = head.strip().lstrip("v_").strip('"')
        payload = payload.strip().strip('"')
        if not raw_code or not payload:
            continue
        f = payload.split("~")
        name = f[1] if len(f) > 1 and f[1] else None
        price = _num_or_none(f[3]) if len(f) > 3 else None
        prev_close = _num_or_none(f[4]) if len(f) > 4 else None
        pct = _num_or_none(f[32]) if len(f) > 32 else None
        volume_hand = _num_or_none(f[36]) if len(f) > 36 else None
        amount_wan = _num_or_none(f[37]) if len(f) > 37 else None
        out[raw_code] = {
            "name": name,
            "price": price,
            "prev_close": prev_close,
            "pct_chg": pct,
            # 腾讯成交量单位=手（A 股一手 100 股），成交额单位=万元
            "volume": volume_hand * 100 if volume_hand is not None else None,
            "amount": amount_wan * 10000 if amount_wan is not None else None,
        }
    return out


def _fetch_spot_backup_tencent() -> Dict[str, Any]:
    """腾讯 qt.gtimg.cn 批量行情备用源（已验证可用）。失败抛错由调用方链式降级。"""
    codes = _fetch_spot_backup_universe()
    symbols = []
    for c in codes:
        sym = _tencent_symbol(c)
        if sym:
            symbols.append(sym)
    if not symbols:
        raise RuntimeError("backup tencent spot: no convertible symbols")
    stocks: List[Dict[str, Any]] = []
    for batch in _backup_code_batches(symbols):
        resp = requests.get(
            "https://qt.gtimg.cn/q=" + ",".join(batch),
            timeout=AK_TIMEOUT,
            headers={"User-Agent": "Mozilla/5.0"},
        )
        resp.raise_for_status()
        parsed = _parse_tencent_payload(resp.text)
        for sym, fields in parsed.items():
            code = sym[:2].upper() + sym[2:]
            if fields.get("price") is None or fields.get("price", 0) <= 0:
                continue  # 停牌/无效行（含 0 价占位）不虚构
            stocks.append(
                {
                    "code": code,
                    "name": fields.get("name"),
                    "price": fields.get("price"),
                    "pct_chg": fields.get("pct_chg"),
                    "volume": fields.get("volume"),
                    "amount": fields.get("amount"),
                    "source": "tencent-backup",
                }
            )
    if not stocks:
        raise RuntimeError("backup tencent spot: empty result")
    return {"count": len(stocks), "stocks": stocks, "source": "tencent-backup"}


def _parse_sina_payload(text: str) -> Dict[str, Dict[str, Any]]:
    """Parse hq.sinajs.cn payload into {raw_code: fields_dict}.

    行格式：var hq_str_sh600519="名称,今开,昨收,现价,最高,最低,...,成交量(股),成交额(元),...日期,时间"；
    pct_chg 现算（现价/昨收-1）×100，昨收 0/缺 → None（不虚构 0）。
    """
    out: Dict[str, Dict[str, Any]] = {}
    for line in text.split("\n"):
        line = line.strip()
        if not line or "=" not in line:
            continue
        head, _, payload = line.partition("=")
        raw_code = head.strip().replace("var hq_str_", "").strip('"')
        payload = payload.strip().strip('"')
        if not raw_code or not payload:
            continue
        f = payload.split(",")
        name = f[0] if len(f) > 0 and f[0] else None
        open_ = _num_or_none(f[1]) if len(f) > 1 else None
        prev_close = _num_or_none(f[2]) if len(f) > 2 else None
        price = _num_or_none(f[3]) if len(f) > 3 else None
        volume = _num_or_none(f[8]) if len(f) > 8 else None
        amount = _num_or_none(f[9]) if len(f) > 9 else None
        pct: Optional[float] = None
        if price is not None and prev_close not in (None, 0):
            pct = round((price / prev_close - 1) * 100, 4)
        out[raw_code] = {
            "name": name,
            "open": open_,
            "prev_close": prev_close,
            "price": price,
            "pct_chg": pct,
            "volume": volume,
            "amount": amount,
        }
    return out


def _fetch_spot_backup_sina() -> Dict[str, Any]:
    """新浪 hq.sinajs.cn 批量行情备用源（已验证可用；需 Referer 头）。失败抛错由调用方链式降级。"""
    codes = _fetch_spot_backup_universe()
    symbols = [c.lower() for c in codes if c.startswith(("SH", "SZ"))]
    if not symbols:
        raise RuntimeError("backup sina spot: no convertible symbols")
    stocks: List[Dict[str, Any]] = []
    for batch in _backup_code_batches(symbols):
        resp = requests.get(
            "https://hq.sinajs.cn/list=" + ",".join(batch),
            timeout=AK_TIMEOUT,
            headers={"Referer": "https://finance.sina.com.cn", "User-Agent": "Mozilla/5.0"},
        )
        resp.raise_for_status()
        resp.encoding = "gbk"
        parsed = _parse_sina_payload(resp.text)
        for raw_code, fields in parsed.items():
            code = raw_code.upper()
            if fields.get("price") is None:
                continue  # 停牌/无效行不虚构
            stocks.append(
                {
                    "code": code,
                    "name": fields.get("name"),
                    "price": fields.get("price"),
                    "pct_chg": fields.get("pct_chg"),
                    "volume": fields.get("volume"),
                    "amount": fields.get("amount"),
                    "source": "sina-backup",
                }
            )
    if not stocks:
        raise RuntimeError("backup sina spot: empty result")
    return {"count": len(stocks), "stocks": stocks, "source": "sina-backup"}


def _fetch_spot() -> Dict[str, Any]:
    """Call the upstream spot snapshot and normalize it. Raises on failure.

    board-fe-2（§1-③ 涨幅榜断源修复）：东财 stock_zh_a_spot_em 上游 82.push2.eastmoney.com
    clist 端点反爬升级（宿主与容器均连不通，RemoteDisconnected，UA/Referer/重试均无效；
    同域 push2his/datacenter-web 正常）。主源失败时自动切备用源：
      1) 腾讯 qt.gtimg.cn 批量行情（已验证可用，全市场逐批拉取）；
      2) 新浪 hq.sinajs.cn 批量行情（已验证可用，需 Referer 头）。
    备用源也失败时照常 raise（端点层降级 503），绝不虚构数据。备用源成功的行带
    source 标注（/spot data 增 source 字段，Node 侧透传可选，不破坏旧契约）。
    """
    try:
        df = _call_akshare(lambda: ak.stock_zh_a_spot_em())
    except Exception as em_exc:  # noqa: BLE001 - 主源失败切备用（外部故障如实降级链）
        logger.warning("stock_zh_a_spot_em (eastmoney clist) failed, trying backup sources: %s", em_exc)
        try:
            return _fetch_spot_backup_tencent()
        except Exception as tx_exc:  # noqa: BLE001 - 腾讯失败再切新浪
            logger.warning("backup tencent spot failed, trying sina: %s", tx_exc)
            try:
                return _fetch_spot_backup_sina()
            except Exception as sina_exc:  # noqa: BLE001 - 全部失败：抛主源异常（如实降级）
                raise RuntimeError(
                    f"all spot sources failed: em={em_exc}; tencent={tx_exc}; sina={sina_exc}"
                ) from em_exc
    if df is None or len(df) == 0:
        raise RuntimeError("upstream akshare failed: empty spot snapshot")
    return _compute_spot(df)


def _get_spot_cached() -> Dict[str, Any]:
    """Spot with SPOT_TTL result cache + single-flight over in-flight fetches.

    Single-flight without double-fetch: the request that finds a stale cache
    grabs the in-flight slot (if free) and does the upstream call; concurrent
    requests see an active in-flight event and wait for it, then read the
    refreshed cache.
    """
    now = time.time()
    data = _SPOT_CACHE["data"]
    if data is not None and (now - _SPOT_CACHE["ts"]) < SPOT_TTL:
        return data

    global _SPOT_INFLIGHT
    with _SPOT_INFLIGHT_LOCK:
        if _SPOT_INFLIGHT is not None:
            event = _SPOT_INFLIGHT
            follower = True
        else:
            event = threading.Event()
            _SPOT_INFLIGHT = event
            follower = False

    if follower:
        # Another request is fetching; wait (bounded by AK_TIMEOUT*retries
        # plus slack) and serve whatever lands in the cache. If the leader
        # failed without caching anything (N2 fix, batch 3b), we must NOT
        # answer ok:true with an empty snapshot — that would look like valid
        # "no stocks" data downstream. Degrade with an explicit reason instead:
        # raise, so /spot converts it to a degraded_response (ok:false).
        event.wait(timeout=(AK_TIMEOUT + 5.0) * (AK_RETRIES + 1))
        data = _SPOT_CACHE["data"]
        if data is not None:
            return data
        raise RuntimeError(
            "single-flight wait timeout: leader fetch failed or is still running, no fresh spot snapshot available"
        )

    try:
        result = _fetch_spot()
        _SPOT_CACHE["data"] = result
        _SPOT_CACHE["ts"] = time.time()
        return result
    finally:
        event.set()
        with _SPOT_INFLIGHT_LOCK:
            _SPOT_INFLIGHT = None


# ---------------------------------------------------------------------------
# Adjust factors (batch 1a wiring, M1): per-code factor series derived from
# the Tencent daily-kline source. akshare 1.18.88 probe (see
# probe_akshare_factors.py): stock_zh_a_hist_tx supports adjust=qfq over the
# same window as adjust="" (raw), so the per-day ratio raw/qfq closes recovers
# the cumulative forward factor. The eastmoney stock_zh_a_hist endpoint is
# unreachable from this deployment (connection reset, probed 2026-12-17) and
# has no direct factor API either, so the tx source is the working choice.
# Factor series are derived, then anchored to list day = 1 (hf convention of
# applyAdjust on the Node side); the first row of the window only yields a
# ratio, not an anchor, so we fetch a fixed lookback window that predates any
# realistic sync start and rescale.
# ---------------------------------------------------------------------------

FACTORS_TTL = 3600.0  # seconds; factor series change only on ex-dividend days
_FACTORS_CACHE: Dict[str, Dict[str, Any]] = {}
_FACTORS_CACHE_LOCK = threading.Lock()
_FACTORS_INFLIGHT: Dict[str, threading.Event] = {}
_FACTORS_INFLIGHT_LOCK = threading.Lock()

# Fetch window for factor derivation: 40 years back from today covers any
# A-share listing date, making the first row the list-day anchor (factor 1).
_FACTORS_LOOKBACK_DAYS = 14600


def _factors_today_yyyymmdd() -> str:
    return datetime.now().strftime("%Y%m%d")


def _factors_window() -> Tuple[str, str]:
    end = _factors_today_yyyymmdd()
    start = (datetime.now() - timedelta(days=_FACTORS_LOOKBACK_DAYS)).strftime("%Y%m%d")
    return start, end


def _raw_to_prefixed(code: str) -> Optional[str]:
    """Accept SH600519 / 600519 / sh600519, return the 6-digit raw code used
    by the tx source, plus the normalized prefixed code. None if unparsable."""
    digits = "".join(ch for ch in str(code or "") if ch.isdigit())
    if not digits or len(digits) > 6:
        return None
    return digits.zfill(6)


def _prefixed_from_digits(digits: str) -> str:
    """Mirror _normalize_code prefixing for a pure 6-digit string."""
    if digits.startswith(("6", "5", "9")):
        return f"SH{digits}"
    if digits.startswith(("4", "8")):
        return f"BJ{digits}"
    return f"SZ{digits}"


def _clean_day_str(raw: Any) -> Optional[str]:
    """Upstream date cell -> YYYY-MM-DD string, or None if unparsable."""
    if isinstance(raw, str) and len(raw) >= 10 and raw[4] == "-":
        return raw[:10]
    try:
        ts = pd.to_datetime(raw)
        if pd.isna(ts):
            return None
        return ts.strftime("%Y-%m-%d")
    except Exception:  # noqa: BLE001
        return None


def _to_float_or_none(raw: Any) -> Optional[float]:
    value = _clean_value(raw)
    if value is None:
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if out == out and out not in (float("inf"), float("-inf")) else None  # noqa: PLR0124


def _derive_factors_frame(raw: pd.DataFrame, qfq: pd.DataFrame) -> List[Dict[str, Any]]:
    """Derive {date, adj_factor} rows from the raw and qfq daily frames.

    The tx qfq series is anchored at the provider's latest day, so per day
    raw/qfq = F(now)/F(day) (decreasing in time). The hf convention on the
    Node side needs list-day-anchored factors (first = 1, rising on each
    ex-div event), which is ratio(first)/ratio(day): with a lookback window
    that reaches the listing day, F(first) = 1 and this recovers F exactly.
    Numeric check (10-send-10 event): raw [10, 5], true F [1, 2], qfq [5, 5]
    -> ratios [2, 1] -> factors [2/2, 2/1] = [1, 2]. Rows missing from
    either frame or with unusable closes are skipped (no fabrication).
    """
    if raw is None or qfq is None or len(raw) == 0 or len(qfq) == 0:
        return []
    qfq_by_date: Dict[str, float] = {}
    for record in qfq.to_dict(orient="records"):
        day = _clean_day_str(record.get("date"))
        close = _to_float_or_none(record.get("close"))
        if day and close is not None and close > 0:
            qfq_by_date[day] = close
    ratios: List[Tuple[str, float]] = []
    for record in raw.to_dict(orient="records"):
        day = _clean_day_str(record.get("date"))
        close = _to_float_or_none(record.get("close"))
        if not day or close is None or close <= 0:
            continue
        qfq_close = qfq_by_date.get(day)
        if qfq_close is None or qfq_close <= 0:
            continue
        ratios.append((day, close / qfq_close))
    if not ratios:
        return []
    anchor = ratios[0][1]
    if not anchor or anchor <= 0:
        return []
    out: List[Dict[str, Any]] = []
    for day, ratio in ratios:
        out.append({"date": day, "adj_factor": round(anchor / ratio, 6)})
    return out


def _fetch_factors(code: str) -> Dict[str, Any]:
    """Call the upstream tx source twice (raw + qfq) and derive the factor
    series. Raises on failure; the endpoint translates that into degrade."""
    digits = _raw_to_prefixed(code)
    if digits is None:
        raise ValueError(f"invalid code param: {code!r}")
    start, end = _factors_window()
    symbol = f"sh{digits}" if digits.startswith(("6", "5", "9")) else f"sz{digits}"

    def fetch(adjust: str) -> pd.DataFrame:
        return _call_akshare(
            lambda: ak.stock_zh_a_hist_tx(
                symbol=symbol, start_date=start, end_date=end, adjust=adjust
            )
        )

    raw_df = fetch("")
    qfq_df = fetch("qfq")
    factors = _derive_factors_frame(raw_df, qfq_df)
    if not factors:
        raise RuntimeError("upstream akshare failed: empty factor series")
    return {
        "count": len(factors),
        "factors": factors,
        "code": _prefixed_from_digits(digits),
    }


def _get_factors_cached(code: str) -> Dict[str, Any]:
    """Factors with per-code TTL cache + single-flight, /spot style."""
    norm = _prefixed_from_digits(_raw_to_prefixed(code) or "")
    now = time.time()
    with _FACTORS_CACHE_LOCK:
        entry = _FACTORS_CACHE.get(norm)
        if entry is not None and (now - entry["ts"]) < FACTORS_TTL:
            return entry["data"]

    global _FACTORS_INFLIGHT
    with _FACTORS_INFLIGHT_LOCK:
        event = _FACTORS_INFLIGHT.get(norm)
        if event is not None:
            follower = True
        else:
            event = threading.Event()
            _FACTORS_INFLIGHT[norm] = event
            follower = False

    if follower:
        # Wait for the leader, then serve cache; if the leader failed and
        # cached nothing, degrade explicitly (never fabricate ok:true).
        event.wait(timeout=(AK_TIMEOUT + 5.0) * (AK_RETRIES + 1) * 4)
        with _FACTORS_CACHE_LOCK:
            entry = _FACTORS_CACHE.get(norm)
        if entry is not None:
            return entry["data"]
        raise RuntimeError(
            "single-flight wait timeout: leader fetch failed or is still running, no factor series available"
        )

    try:
        result = _fetch_factors(code)
        with _FACTORS_CACHE_LOCK:
            _FACTORS_CACHE[norm] = {"ts": time.time(), "data": result}
        return result
    finally:
        event.set()
        with _FACTORS_INFLIGHT_LOCK:
            _FACTORS_INFLIGHT.pop(norm, None)


def _factors_start_ok(start: Optional[str]) -> bool:
    """start param must be YYYY-MM-DD or absent."""
    if start is None or start == "":
        return True
    try:
        datetime.strptime(start, "%Y-%m-%d")
        return True
    except ValueError:
        return False


def _factors_end_ok(end: Optional[str]) -> bool:
    if end is None or end == "":
        return True
    try:
        datetime.strptime(end, "%Y-%m-%d")
        return True
    except ValueError:
        return False


def _filter_factors_window(
    factors: List[Dict[str, Any]], start: Optional[str], end: Optional[str]
) -> List[Dict[str, Any]]:
    """Optional inclusive [start, end] filter on the derived series."""
    if not start and not end:
        return factors
    return [
        row
        for row in factors
        if (not start or row["date"] >= start) and (not end or row["date"] <= end)
    ]


@app.get("/api/factors")
def factors(
    code: str = Query(..., description="Stock code, e.g. SH600519 or 600519"),
    start: Optional[str] = Query(None, description="Optional start date, YYYY-MM-DD (inclusive)"),
    end: Optional[str] = Query(None, description="Optional end date, YYYY-MM-DD (inclusive)"),
):
    """Per-code adjust-factor series {date, adj_factor} (list day anchored to 1).

    Degrades like every other endpoint: upstream failure -> 503 {ok:false}.
    """
    if _raw_to_prefixed(code) is None:
        return degraded_response(f"invalid code param, expected 6-digit A-share code: {code!r}", 400)
    if not _factors_start_ok(start) or not _factors_end_ok(end):
        return degraded_response(
            f"invalid start/end param, expected YYYY-MM-DD: start={start!r} end={end!r}", 400
        )
    try:
        data = _get_factors_cached(code)
    except Exception as exc:  # noqa: BLE001 - degrade, never 500 on upstream
        return degraded_response(f"upstream akshare failed: {exc}")
    rows = _filter_factors_window(data["factors"], start or None, end or None)
    return ok_response({"count": len(rows), "factors": rows, "code": data["code"]})


@app.get("/spot")
def spot():
    """Full-market realtime snapshot (no date: it is a live quote board)."""
    try:
        data = _get_spot_cached()
    except Exception as exc:  # noqa: BLE001 - degrade, never 500 on upstream
        return degraded_response(f"upstream akshare failed: {exc}")
    return ok_response(data)


# ---------------------------------------------------------------------------
# Industry mapping (board-fe-2 §1-②): A股行业归属回填源。
# 源优先级（东财 clist 反爬，同任务书 §1-③ 同因）：
#   1) ak.stock_board_industry_name_em / cons_em（东财行业——同受反爬影响，实测 RemoteDisconnected）；
#   2) ak.stock_board_industry_cons_ths（同花顺成分）——akshare 1.18.88 中该接口不存在，
#      stock_board_industry_info_ths 仅板块行情无成分，不可用（实测）；
#   3) 申万一级行业（legulegu）：ak.sw_index_first_info() 返回 31 个一级行业，
#      ak.sw_index_third_cons(symbol='801120.SI') 返回成分股（股票代码 600419.SH 形式、
#      含 申万1级 列）——实测可用，且非东财域。腾讯/新浪无行业接口。
# 故行业映射以申万一级为主源（如实记录 source=sw-industry-cons）。
# 覆盖范围：仅 A 股（SH/SZ/BJ）；港股/美股行业无可用免费源——缺口如实标注不虚构（PM 口径④）。
# ---------------------------------------------------------------------------

_INDUSTRY_TTL = 86400.0  # seconds; industry mapping changes only on reclassifications
_INDUSTRY_CACHE: Dict[str, Any] = {"data": None, "ts": 0.0}
_INDUSTRY_INFLIGHT: Optional[threading.Event] = None
_INDUSTRY_INFLIGHT_LOCK = threading.Lock()


def _compute_industry_map() -> Dict[str, Any]:
    """Build {code: industry} from 申万一级行业成分 (legulegu, non-eastmoney source).

    ak.sw_index_first_info() 给出 31 个申万一级行业（如 801120.SI）；
    逐行业 ak.sw_index_third_cons(symbol=code) 拉成分股（股票代码如 600419.SH，
    含 申万1级 列即一级行业名），共 31 次请求；legulegu 限频下单请求会间歇返回
    「No tables found」，故对每行业做最多 3 轮重试（轮间退避 2s/4s，实测可恢复）；
    单行业最终失败记 warning 跳过（不中断全量）；映射空时抛错（如实降级）。
    返回 {count, mapping: {SH600519: 食品饮料, ...}, source: 'sw-industry-cons'}。
    """
    boards_df = _call_akshare(lambda: ak.sw_index_first_info())
    if boards_df is None or len(boards_df) == 0:
        raise RuntimeError("industry map: no SW first-level industries returned")
    mapping: Dict[str, str] = {}
    for record in boards_df.to_dict(orient="records"):
        board_code = _clean_value(record.get("行业代码") or record.get("code") or record.get("代码"))
        board_name = _clean_value(record.get("行业名称") or record.get("name") or record.get("名称"))
        if not board_code or not isinstance(board_code, str):
            continue
        cons_df: Optional[pd.DataFrame] = None
        # legulegu 限频：同一请求隔几秒重试实测可恢复（非稳定失败），最多 3 轮。
        for attempt, backoff in enumerate((0.0, 2.0, 4.0)):
            if backoff:
                time.sleep(backoff)
            try:
                cons_df = _call_akshare(
                    lambda c=board_code: ak.sw_index_third_cons(symbol=c)
                )
                break
            except Exception as exc:  # noqa: BLE001 - 限频/网络抖动重试
                if attempt == 2:
                    logger.warning(
                        "industry cons for SW board %s failed after %d attempts: %s",
                        board_code,
                        attempt + 1,
                        exc,
                    )
        if cons_df is None or len(cons_df) == 0:
            continue
        for row in cons_df.to_dict(orient="records"):
            code = _normalize_code(row.get("股票代码") or row.get("代码") or row.get("code"))
            if not code:
                continue
            # 优先成分行的 申万1级 列（一级行业名），缺失时退回板块表的行业名称。
            industry = _clean_value(row.get("申万1级")) or (
                board_name if isinstance(board_name, str) else None
            )
            if industry:
                mapping[code] = industry
    if not mapping:
        raise RuntimeError("industry map: empty mapping (all boards failed)")
    return {"count": len(mapping), "mapping": mapping, "source": "sw-industry-cons"}


def _get_industry_map_cached() -> Dict[str, Any]:
    """Industry map with TTL cache + single-flight, /spot style."""
    now = time.time()
    if _INDUSTRY_CACHE["data"] is not None and (now - _INDUSTRY_CACHE["ts"]) < _INDUSTRY_TTL:
        return _INDUSTRY_CACHE["data"]

    global _INDUSTRY_INFLIGHT
    with _INDUSTRY_INFLIGHT_LOCK:
        if _INDUSTRY_INFLIGHT is not None:
            event = _INDUSTRY_INFLIGHT
            follower = True
        else:
            event = threading.Event()
            _INDUSTRY_INFLIGHT = event
            follower = False

    if follower:
        event.wait(timeout=(AK_TIMEOUT + 5.0) * (AK_RETRIES + 1) * 4)
        if _INDUSTRY_CACHE["data"] is not None:
            return _INDUSTRY_CACHE["data"]
        raise RuntimeError(
            "single-flight wait timeout: leader industry fetch failed or is still running"
        )

    try:
        result = _compute_industry_map()
        _INDUSTRY_CACHE["data"] = result
        _INDUSTRY_CACHE["ts"] = time.time()
        return result
    finally:
        event.set()
        with _INDUSTRY_INFLIGHT_LOCK:
            _INDUSTRY_INFLIGHT = None


@app.get("/industry-map")
def industry_map():
    """A股行业归属映射（board-fe-2 §1-②）。降级语义同全站：失败 503 {ok:false}。

    覆盖范围披露（PM 口径④）：仅 A 股（SH/SZ/BJ 前缀）；港股 HK/美股 US 无可用
    免费行业源，不返回也不虚构。来源标注 source=sw-industry-cons（申万一级行业成分，
    legulegu 数据源）。
    """
    try:
        data = _get_industry_map_cached()
    except Exception as exc:  # noqa: BLE001 - degrade, never 500 on upstream
        return degraded_response(f"upstream akshare failed: {exc}")
    return ok_response(data)


def _compute_theme_map(df: pd.DataFrame) -> Dict[str, Any]:
    """Industry/theme board list from Eastmoney, sorted by change pct."""
    if df is None or len(df) == 0:
        return {"themes": [], "count": 0}

    themes: List[Dict[str, Any]] = []
    for record in df.to_dict(orient="records"):
        themes.append(
            {
                "name": _clean_value(record.get("板块名称")),
                "change_pct": _clean_value(record.get("涨跌幅")),
                "lead_stock": _clean_value(record.get("领涨股票")),
                "lead_stock_change_pct": _clean_value(
                    record.get("领涨股票-涨跌幅")
                ),
            }
        )

    def _pct(theme: Dict[str, Any]) -> float:
        value = theme.get("change_pct")
        return value if isinstance(value, (int, float)) else float("-inf")

    themes.sort(key=_pct, reverse=True)
    return {"count": len(themes), "themes": themes}
