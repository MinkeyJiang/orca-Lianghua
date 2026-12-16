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
from datetime import datetime, timezone
from functools import lru_cache
from typing import Any, Callable, Dict, List, Optional

import pandas as pd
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
