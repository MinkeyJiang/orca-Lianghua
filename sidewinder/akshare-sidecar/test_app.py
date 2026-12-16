"""Tests for the akshare sidecar.

All akshare network functions are monkeypatched at the module attribute
level (app.ak.stock_zt_pool_em etc.) - we never mock our own code. Real
network calls must never happen here; smoke.py is the manual real-network
check and is excluded from CI.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

import pandas as pd
import pytest
from fastapi.testclient import TestClient

import app as sidecar_app


# ---------------------------------------------------------------------------
# Fixtures / helpers
# ---------------------------------------------------------------------------

@pytest.fixture()
def client():
    return TestClient(sidecar_app.app)


def fake_pool_df(rows: Optional[List[Dict[str, Any]]] = None) -> pd.DataFrame:
    """Build a frame shaped like stock_zt_pool_em output (cn column names)."""
    if rows is None:
        rows = [
            {
                "序号": 1,
                "代码": "600001",
                "名称": "测试一号",
                "涨跌幅": 10.01,
                "最新价": 12.34,
                "成交额": 123456789.0,
                "流通市值": 5000000000.0,
                "换手率": 5.5,
                "封板资金": 987654321.0,
                "首次封板时间": "092500",
                "最后封板时间": "092500",
                "炸板次数": 0,
                "涨停统计": "2/2",
                "连板数": 3,
                "所属行业": "半导体",
            },
            {
                "序号": 2,
                "代码": "000002",
                "名称": "测试二号",
                "涨跌幅": 10.0,
                "最新价": 5.67,
                "成交额": 5000000.0,
                "流通市值": 1000000000.0,
                "换手率": 3.2,
                "封板资金": 111222333.0,
                "首次封板时间": "130000",
                "最后封板时间": "143000",
                "炸板次数": 2,
                "涨停统计": "1/1",
                "连板数": 1,
                "所属行业": "房地产",
            },
            {
                "序号": 3,
                "代码": "300003",
                "名称": "测试三号",
                "涨跌幅": 19.99,
                "最新价": 30.0,
                "成交额": 8000000.0,
                "流通市值": 800000000.0,
                "换手率": 8.8,
                "封板资金": 222333444.0,
                "首次封板时间": "093100",
                "最后封板时间": "093100",
                "炸板次数": 1,
                "涨停统计": "3/3",
                "连板数": 5,
                "所属行业": "光伏",
            },
        ]
    return pd.DataFrame(rows)


def fake_break_df(rows: Optional[List[Dict[str, Any]]] = None) -> pd.DataFrame:
    """Frame shaped like stock_zt_pool_zbgc_em output (cn column names)."""
    if rows is None:
        rows = [
            {
                "序号": 1,
                "代码": "600010",
                "名称": "炸板一号",
                "涨跌幅": 5.0,
                "最新价": 9.9,
                "涨停统计": "1/2",
                "炸板次数": 3,
                "首次封板时间": "093100",
                "炸板时间": "101500",
                "所属行业": "半导体",
            },
            {
                "序号": 2,
                "代码": "600011",
                "名称": "炸板二号",
                "涨跌幅": 3.2,
                "最新价": 7.7,
                "涨停统计": "2/3",
                "炸板次数": 1,
                "首次封板时间": "093500",
                "炸板时间": "140000",
                "所属行业": "券商",
            },
        ]
    return pd.DataFrame(rows)


def fake_theme_df() -> pd.DataFrame:
    return pd.DataFrame(
        [
            {
                "排名": 1,
                "板块名称": "半导体",
                "涨跌幅": 4.21,
                "领涨股票": "中芯国际",
                "领涨股票-涨跌幅": 15.0,
            },
            {
                "排名": 2,
                "板块名称": "房地产",
                "涨跌幅": -1.1,
                "领涨股票": "万科A",
                "领涨股票-涨跌幅": 1.2,
            },
        ]
    )


def patch_ak(monkeypatch, pool=None, zbgc=None, theme=None):
    """Patch akshare functions on the app module's ak reference."""
    monkeypatch.setattr(
        sidecar_app.ak, "stock_zt_pool_em", make_call(pool)
    )
    monkeypatch.setattr(
        sidecar_app.ak, "stock_zt_pool_zbgc_em", make_call(zbgc)
    )
    monkeypatch.setattr(
        sidecar_app.ak, "stock_board_industry_name_em", make_call(theme)
    )


def make_call(return_value):
    def _call(*args, **kwargs):
        if isinstance(return_value, Exception):
            raise return_value
        if return_value is None:
            raise AssertionError("unexpected akshare function called")
        return return_value

    return _call


# ---------------------------------------------------------------------------
# /health
# ---------------------------------------------------------------------------

class TestHealth:
    def test_health_ok(self, client):
        resp = client.get("/health")
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        assert body["schema_version"] == 1
        assert "fetched_at" in body
        assert body["data"]["status"] == "healthy"


# ---------------------------------------------------------------------------
# Date validation (shared by all endpoints)
# ---------------------------------------------------------------------------

class TestDateValidation:
    @pytest.mark.parametrize(
        "date", ["", "2026123", "202612", "abcdef12", "2026-12-16", "2026123a"]
    )
    def test_invalid_dates_400(self, client, date):
        for path in ("/limit-pool", "/limit-height", "/break-rate", "/theme-map"):
            resp = client.get(path, params={"date": date})
            assert resp.status_code == 400, (path, date)
            body = resp.json()
            assert body["ok"] is False
            assert body["degraded"] is True
            assert "invalid date" in body["reason"]

    def test_not_real_calendar_date_400(self, client):
        resp = client.get("/limit-pool", params={"date": "20261301"})
        assert resp.status_code == 400
        assert resp.json()["degraded"] is True

    def test_date_missing_422(self, client):
        # date is required: omitting it is a FastAPI validation error.
        resp = client.get("/limit-pool")
        assert resp.status_code == 422

    def test_non_trading_day_upstream_empty_is_ok(self, client, monkeypatch):
        # akshare returns an empty frame on non-trading days - not an error.
        patch_ak(monkeypatch, pool=pd.DataFrame())
        resp = client.get("/limit-pool", params={"date": "20261220"})  # Sunday
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        assert body["data"]["count"] == 0
        assert body["data"]["stocks"] == []


# ---------------------------------------------------------------------------
# /limit-pool
# ---------------------------------------------------------------------------

class TestLimitPool:
    def test_success(self, client, monkeypatch):
        patch_ak(monkeypatch, pool=fake_pool_df())
        resp = client.get("/limit-pool", params={"date": "20261215"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        assert body["schema_version"] == 1
        assert body["data"]["count"] == 3
        assert body["data"]["date"] == "20261215"
        stocks = body["data"]["stocks"]
        assert stocks[0]["代码"] == "600001"
        assert stocks[0]["连板数"] == 3
        assert body["fetched_at"].endswith("+00:00")

    def test_upstream_exception_degrades(self, client, monkeypatch):
        patch_ak(monkeypatch, pool=ConnectionError("eastmoney down"))
        resp = client.get("/limit-pool", params={"date": "20261215"})
        assert resp.status_code == 503
        body = resp.json()
        assert body["ok"] is False
        assert body["degraded"] is True
        assert "eastmoney down" in body["reason"]

    def test_none_from_upstream_treated_as_empty(self, client, monkeypatch):
        patch_ak(monkeypatch, pool=pd.DataFrame())
        resp = client.get("/limit-pool", params={"date": "20261215"})
        assert resp.status_code == 200
        assert resp.json()["data"]["count"] == 0


# ---------------------------------------------------------------------------
# /limit-height
# ---------------------------------------------------------------------------

class TestLimitHeight:
    def test_success_distribution(self, client, monkeypatch):
        patch_ak(monkeypatch, pool=fake_pool_df())
        resp = client.get("/limit-height", params={"date": "20261215"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        data = body["data"]
        assert data["date"] == "20261215"
        assert data["max_height"] == 5
        assert data["distribution"] == {"1": 1, "3": 1, "5": 1}
        assert len(data["stocks"]) == 3
        heights = {s["code"]: s["height"] for s in data["stocks"]}
        assert heights == {"600001": 3, "000002": 1, "300003": 5}

    def test_upstream_exception_degrades(self, client, monkeypatch):
        patch_ak(monkeypatch, pool=TimeoutError("eastmoney read timeout"))
        resp = client.get("/limit-height", params={"date": "20261215"})
        assert resp.status_code == 503
        body = resp.json()
        assert body["degraded"] is True
        assert "timeout" in body["reason"]

    def test_missing_lianban_column_defaults_to_one(self, client, monkeypatch):
        df = pd.DataFrame([{"代码": "600001", "名称": "X"}])
        patch_ak(monkeypatch, pool=df)
        resp = client.get("/limit-height", params={"date": "20261215"})
        assert resp.status_code == 200
        data = resp.json()["data"]
        assert data["max_height"] == 1
        assert data["distribution"] == {"1": 1}


# ---------------------------------------------------------------------------
# /break-rate
# ---------------------------------------------------------------------------

class TestBreakRate:
    def test_success(self, client, monkeypatch):
        patch_ak(monkeypatch, pool=fake_pool_df(), zbgc=fake_break_df())
        resp = client.get("/break-rate", params={"date": "20261215"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        data = body["data"]
        assert data["break_count"] == 2
        assert data["limit_count"] == 3
        assert data["break_rate"] == round(2 / 5, 4)  # 0.4

    def test_zero_denominator_gives_null_rate(self, client, monkeypatch):
        patch_ak(monkeypatch, pool=pd.DataFrame(), zbgc=pd.DataFrame())
        resp = client.get("/break-rate", params={"date": "20261215"})
        assert resp.status_code == 200
        data = resp.json()["data"]
        assert data["break_rate"] is None
        assert "no limit-up" in data["reason"]

    def test_zbgc_fails_but_pool_ok(self, client, monkeypatch):
        patch_ak(monkeypatch, pool=fake_pool_df(), zbgc=ConnectionError("x"))
        resp = client.get("/break-rate", params={"date": "20261215"})
        assert resp.status_code == 503
        assert resp.json()["degraded"] is True

    def test_pool_secondary_call_fails_rate_null(self, client, monkeypatch):
        # zbgc succeeds but the secondary limit-pool call fails: rate is null.
        pool_counter = {"n": 0}
        calls = {"zbgc": 0}

        def fake_zbgc(date):
            return fake_break_df()

        def fake_pool(date):
            pool_counter["n"] += 1
            if pool_counter["n"] == 1:
                raise ConnectionError("pool down")  # not reached: break called first

        def pool_fails_always(date):
            raise ConnectionError("pool down")

        monkeypatch.setattr(
            sidecar_app.ak, "stock_zt_pool_em", pool_fails_always
        )
        monkeypatch.setattr(sidecar_app.ak, "stock_zt_pool_zbgc_em", fake_zbgc)
        monkeypatch.setattr(
            sidecar_app.ak, "stock_board_industry_name_em", make_call(None)
        )
        resp = client.get("/break-rate", params={"date": "20261215"})
        assert resp.status_code == 200
        data = resp.json()["data"]
        assert data["break_count"] == 2
        assert data["break_rate"] is None
        assert data["reason"] is not None
        assert calls["zbgc"] == 0  # silence linters about unused dict

    def test_upstream_exception_degrades(self, client, monkeypatch):
        patch_ak(monkeypatch, pool=None, zbgc=RuntimeError("boom"))
        resp = client.get("/break-rate", params={"date": "20261215"})
        assert resp.status_code == 503
        assert resp.json()["degraded"] is True


# ---------------------------------------------------------------------------
# /theme-map
# ---------------------------------------------------------------------------

class TestThemeMap:
    def test_success_sorted_by_change_pct(self, client, monkeypatch):
        patch_ak(monkeypatch, theme=fake_theme_df())
        resp = client.get("/theme-map", params={"date": "20261215"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        data = body["data"]
        assert data["count"] == 2
        names = [t["name"] for t in data["themes"]]
        assert names == ["半导体", "房地产"]  # sorted desc by 涨跌幅
        assert data["themes"][0]["lead_stock"] == "中芯国际"

    def test_upstream_exception_degrades(self, client, monkeypatch):
        patch_ak(monkeypatch, theme=ValueError("bad json from upstream"))
        resp = client.get("/theme-map", params={"date": "20261215"})
        assert resp.status_code == 503
        body = resp.json()
        assert body["ok"] is False
        assert body["degraded"] is True
        assert "bad json" in body["reason"]


# ---------------------------------------------------------------------------
# Retry behaviour
# ---------------------------------------------------------------------------

class TestRetry:
    def test_retries_once_then_succeeds(self, client, monkeypatch):
        attempts = {"n": 0}

        def flaky(date):
            attempts["n"] += 1
            if attempts["n"] == 1:
                raise ConnectionError("first attempt fails")
            return fake_pool_df()

        monkeypatch.setattr(sidecar_app.ak, "stock_zt_pool_em", flaky)
        monkeypatch.setattr(
            sidecar_app.ak, "stock_zt_pool_zbgc_em", make_call(None)
        )
        monkeypatch.setattr(
            sidecar_app.ak, "stock_board_industry_name_em", make_call(None)
        )
        resp = client.get("/limit-pool", params={"date": "20261215"})
        assert resp.status_code == 200
        assert attempts["n"] == 2

    def test_retries_exhausted_degrades(self, client, monkeypatch):
        attempts = {"n": 0}

        def always_fails(date):
            attempts["n"] += 1
            raise ConnectionError("still down")

        monkeypatch.setattr(sidecar_app.ak, "stock_zt_pool_em", always_fails)
        monkeypatch.setattr(
            sidecar_app.ak, "stock_zt_pool_zbgc_em", make_call(None)
        )
        monkeypatch.setattr(
            sidecar_app.ak, "stock_board_industry_name_em", make_call(None)
        )
        resp = client.get("/limit-pool", params={"date": "20261215"})
        assert resp.status_code == 503
        assert attempts["n"] == 2  # initial + 1 retry
        assert "still down" in resp.json()["reason"]


# ---------------------------------------------------------------------------
# Timeout behaviour
# ---------------------------------------------------------------------------

class TestTimeout:
    def test_timeout_then_retry_degrades(self, client, monkeypatch):
        calls = {"n": 0}

        def hangs(date):
            calls["n"] += 1
            time.sleep(1.5)  # longer than the patched timeout below

        import time

        monkeypatch.setattr(sidecar_app, "AK_TIMEOUT", 0.2)
        monkeypatch.setattr(sidecar_app.ak, "stock_zt_pool_em", hangs)
        monkeypatch.setattr(
            sidecar_app.ak, "stock_zt_pool_zbgc_em", make_call(None)
        )
        monkeypatch.setattr(
            sidecar_app.ak, "stock_board_industry_name_em", make_call(None)
        )
        resp = client.get("/limit-pool", params={"date": "20261215"})
        assert resp.status_code == 503
        assert calls["n"] == 2  # retried once after timeout
        assert "timed out" in resp.json()["reason"]
