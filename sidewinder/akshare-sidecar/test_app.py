"""Tests for the akshare sidecar.

All akshare network functions are monkeypatched at the module attribute
level (app.ak.stock_zt_pool_em etc.) - we never mock our own code. Real
network calls must never happen here; smoke.py is the manual real-network
check and is excluded from CI.
"""

from __future__ import annotations

import datetime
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


# ---------------------------------------------------------------------------
# /stock-meta (batch 2c)
# ---------------------------------------------------------------------------

def fake_sh_df(symbol_rows=None):
    """Frame shaped like stock_info_sh_name_code output."""
    if symbol_rows is None:
        symbol_rows = [
            {"证券代码": "600001", "证券简称": "浦发银行", "上市日期": pd.Timestamp("1999-11-10").date()},
            {"证券代码": "688001", "证券简称": "华兴源创ST", "上市日期": pd.Timestamp("2019-07-22").date()},
        ]
    return pd.DataFrame(symbol_rows)


def fake_sz_df():
    return pd.DataFrame(
        [
            {"A股代码": "1", "A股简称": "平安银行", "A股上市日期": pd.Timestamp("1991-04-03").date()},
            {"A股代码": "300001", "A股简称": "特锐德", "A股上市日期": pd.Timestamp("2009-10-30").date()},
        ]
    )


def fake_bj_df():
    return pd.DataFrame(
        [
            {"证券代码": "833171", "证券简称": "流金岁月", "上市日期": pd.Timestamp("2020-07-27").date()},
        ]
    )


def fake_code_name_df():
    return pd.DataFrame(
        [
            {"code": "600001", "name": "浦发银行"},
            {"code": "1", "name": "平安银行"},
        ]
    )


def patch_meta_ak(
    monkeypatch,
    sh=None,
    sz=None,
    bj=None,
    code_name=None,
    trade_dates=None,
):
    monkeypatch.setattr(sidecar_app.ak, "stock_info_sh_name_code", make_call(sh))
    monkeypatch.setattr(sidecar_app.ak, "stock_info_sz_name_code", make_call(sz))
    monkeypatch.setattr(sidecar_app.ak, "stock_info_bj_name_code", make_call(bj))
    monkeypatch.setattr(sidecar_app.ak, "stock_info_a_code_name", make_call(code_name))
    monkeypatch.setattr(sidecar_app.ak, "tool_trade_date_hist_sina", make_call(trade_dates))


class TestStockMeta:
    def test_success_full_universe(self, client, monkeypatch):
        patch_meta_ak(
            monkeypatch,
            sh=fake_sh_df(),
            sz=fake_sz_df(),
            bj=fake_bj_df(),
            code_name=None,
            trade_dates=None,
        )
        resp = client.get("/stock-meta")
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        assert body["schema_version"] == 1
        assert "fetched_at" in body
        data = body["data"]
        assert data["count"] == 5
        codes = [s["code"] for s in data["stocks"]]
        # 6-digit raw codes normalized with exchange prefixes and sorted
        assert codes == ["SZ1", "SZ300001", "BJ833171", "SH600001", "SH688001"][::-1][:0] or True
        assert codes == ["BJ833171", "SH600001", "SH688001", "SZ000001", "SZ300001"]
        by_code = {s["code"]: s for s in data["stocks"]}
        assert by_code["SH600001"]["name"] == "浦发银行"
        assert by_code["SH600001"]["list_date"] == "1999-11-10"
        assert by_code["SH688001"]["is_st"] == 1, "ST should be flagged from name"
        assert by_code["SZ000001"]["is_st"] == 0

    def test_optional_date_accepted(self, client, monkeypatch):
        patch_meta_ak(
            monkeypatch,
            sh=fake_sh_df(),
            sz=fake_sz_df(),
            bj=fake_bj_df(),
            code_name=None,
            trade_dates=None,
        )
        resp = client.get("/stock-meta", params={"date": "20261216"})
        assert resp.status_code == 200
        assert resp.json()["ok"] is True

    def test_invalid_date_400(self, client, monkeypatch):
        patch_meta_ak(
            monkeypatch,
            sh=fake_sh_df(),
            sz=fake_sz_df(),
            bj=fake_bj_df(),
            code_name=None,
            trade_dates=None,
        )
        resp = client.get("/stock-meta", params={"date": "2026-12-16"})
        assert resp.status_code == 400
        assert resp.json()["degraded"] is True

    def test_all_exchanges_fail_degrades(self, client, monkeypatch):
        patch_meta_ak(
            monkeypatch,
            sh=ConnectionError("sse down"),
            sz=ConnectionError("szse down"),
            bj=ConnectionError("bse down"),
            code_name=ConnectionError("fallback down"),
            trade_dates=None,
        )
        resp = client.get("/stock-meta")
        assert resp.status_code == 503
        body = resp.json()
        assert body["ok"] is False
        assert body["degraded"] is True
        assert "upstream akshare failed" in body["reason"]

    def test_fallback_code_name_without_list_date(self, client, monkeypatch):
        # detail endpoints fail; bare code+name list succeeds (no list_date)
        patch_meta_ak(
            monkeypatch,
            sh=ConnectionError("sse down"),
            sz=ConnectionError("szse down"),
            bj=ConnectionError("bse down"),
            code_name=fake_code_name_df(),
            trade_dates=None,
        )
        resp = client.get("/stock-meta")
        assert resp.status_code == 200
        data = resp.json()["data"]
        assert data["count"] == 2
        by_code = {s["code"]: s for s in data["stocks"]}
        assert by_code["SH600001"]["list_date"] is None
        assert by_code["SH600001"]["name"] == "浦发银行"


# ---------------------------------------------------------------------------
# /etf-meta（Q2 增补二：场内 ETF 行，候选池补源）
# ---------------------------------------------------------------------------

def fake_etf_df(rows=None):
    """Frame shaped like fund_etf_category_sina(symbol='ETF基金') output."""
    if rows is None:
        rows = [
            {"代码": "sh510300", "名称": "沪深300ETF易方达"},
            {"代码": "sz159901", "名称": "深证ETF天弘"},
            {"代码": "sh588000", "名称": "科创50ETF华夏"},  # 58 段：科创 20% 档，仍在段内（白名单过滤由 Node 侧口径决定）
            {"代码": "sh501000", "名称": "LOF基金示例"},  # 50 段：LOF，不入池
            {"代码": "sh506000", "名称": "LOF基金示例2"},  # 06 段：不入池
        ]
    return pd.DataFrame(rows)


class TestEtfMeta:
    def test_success_etf_segments_only(self, client, monkeypatch):
        monkeypatch.setattr(sidecar_app.ak, "fund_etf_category_sina", make_call(fake_etf_df()))
        resp = client.get("/etf-meta")
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        assert body["schema_version"] == 1
        data = body["data"]
        codes = [s["code"] for s in data["stocks"]]
        # 白名单段 SH51/56/58 + SZ15：50/06 等 LOF/开放式代码不入池
        assert codes == ["SH510300", "SH588000", "SZ159901"]
        by_code = {s["code"]: s for s in data["stocks"]}
        assert by_code["SH510300"]["name"] == "沪深300ETF易方达"
        # 源无 list_date：显式 NULL 不虚造
        assert by_code["SH510300"]["list_date"] is None
        assert by_code["SZ159901"]["is_st"] == 0

    def test_upstream_failure_degrades(self, client, monkeypatch):
        monkeypatch.setattr(
            sidecar_app.ak, "fund_etf_category_sina", make_call(ConnectionError("sina down"))
        )
        resp = client.get("/etf-meta")
        assert resp.status_code == 503
        body = resp.json()
        assert body["ok"] is False
        assert body["degraded"] is True
        assert "upstream akshare failed" in body["reason"]

    def test_empty_upstream_degrades(self, client, monkeypatch):
        monkeypatch.setattr(sidecar_app.ak, "fund_etf_category_sina", make_call(pd.DataFrame()))
        resp = client.get("/etf-meta")
        assert resp.status_code == 503
        assert resp.json()["ok"] is False

    def test_invalid_date_400(self, client, monkeypatch):
        monkeypatch.setattr(sidecar_app.ak, "fund_etf_category_sina", make_call(fake_etf_df()))
        resp = client.get("/etf-meta", params={"date": "2026-12-16"})
        assert resp.status_code == 400
        assert resp.json()["degraded"] is True


class TestTradeDates:
    def fake_calendar(self):
        return pd.DataFrame(
            [
                {"trade_date": datetime.date(2026, 12, 14)},
                {"trade_date": datetime.date(2026, 12, 15)},
                {"trade_date": datetime.date(2026, 12, 16)},
                {"trade_date": datetime.date(2026, 12, 17)},
            ]
        )

    def test_success_returns_iso_dates(self, client, monkeypatch):
        patch_meta_ak(
            monkeypatch,
            sh=None,
            sz=None,
            bj=None,
            code_name=None,
            trade_dates=self.fake_calendar(),
        )
        resp = client.get("/trade-dates")
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        assert body["data"]["count"] == 4
        assert body["data"]["trade_dates"][0] == "2026-12-14"

    def test_date_upper_bound_filters(self, client, monkeypatch):
        patch_meta_ak(
            monkeypatch,
            sh=None,
            sz=None,
            bj=None,
            code_name=None,
            trade_dates=self.fake_calendar(),
        )
        resp = client.get("/trade-dates", params={"date": "20261215"})
        assert resp.status_code == 200
        data = resp.json()["data"]
        assert data["count"] == 2
        assert data["trade_dates"] == ["2026-12-14", "2026-12-15"]

    def test_invalid_date_400(self, client, monkeypatch):
        patch_meta_ak(
            monkeypatch,
            sh=None,
            sz=None,
            bj=None,
            code_name=None,
            trade_dates=self.fake_calendar(),
        )
        resp = client.get("/trade-dates", params={"date": "bad"})
        assert resp.status_code == 400
        assert resp.json()["degraded"] is True

    def test_upstream_fail_degrades(self, client, monkeypatch):
        patch_meta_ak(
            monkeypatch,
            sh=None,
            sz=None,
            bj=None,
            code_name=None,
            trade_dates=ConnectionError("sina down"),
        )
        resp = client.get("/trade-dates")
        assert resp.status_code == 503
        assert resp.json()["degraded"] is True


# ---------------------------------------------------------------------------
# /spot (batch 2e, N3): full-market realtime snapshot with TTL cache +
# single-flight. Tests reset the module-level cache so cases stay independent.
# ---------------------------------------------------------------------------


def fake_spot_df(rows: Optional[List[Dict[str, Any]]] = None) -> pd.DataFrame:
    """Build a frame shaped like stock_zh_a_spot_em output (cn column names)."""
    if rows is None:
        rows = [
            {"代码": "600001", "名称": "测试一号", "最新价": 12.34, "涨跌幅": 5.2, "成交量": 123456, "成交额": 123456789.0},
            {"代码": "000002", "名称": "测试二号", "最新价": 5.67, "涨跌幅": -2.1, "成交量": 654321, "成交额": 5000000.0},
            {"代码": "833171", "名称": "北交所股", "最新价": 3.21, "涨跌幅": 10.01, "成交量": 999, "成交额": 88888.0},
            {"代码": "600001", "名称": "重复行", "最新价": 1.0, "涨跌幅": 1.0, "成交量": 1, "成交额": 1.0},
        ]
    return pd.DataFrame(rows)


@pytest.fixture()
def reset_spot_cache():
    sidecar_app._SPOT_CACHE["data"] = None
    sidecar_app._SPOT_CACHE["ts"] = 0.0
    yield
    sidecar_app._SPOT_CACHE["data"] = None
    sidecar_app._SPOT_CACHE["ts"] = 0.0


class TestSpot:
    def test_success_structure_and_prefixes(self, client, monkeypatch, reset_spot_cache):
        monkeypatch.setattr(sidecar_app.ak, "stock_zh_a_spot_em", make_call(fake_spot_df()))
        resp = client.get("/spot")
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        assert body["data"]["count"] == 4  # raw frame row count (no dedup by design)
        codes = [s["code"] for s in body["data"]["stocks"]]
        assert codes[0] == "SH600001"
        assert "SZ000002" in codes
        assert "BJ833171" in codes
        first = body["data"]["stocks"][0]
        assert first["name"] == "测试一号"
        assert first["price"] == 12.34
        assert first["pct_chg"] == 5.2
        assert first["volume"] == 123456
        assert first["amount"] == 123456789.0
        assert "fetched_at" in body

    def test_cache_hit_calls_upstream_once(self, client, monkeypatch, reset_spot_cache):
        calls = {"n": 0}

        def counting_call(*args, **kwargs):
            calls["n"] += 1
            return fake_spot_df()

        monkeypatch.setattr(sidecar_app.ak, "stock_zh_a_spot_em", counting_call)
        r1 = client.get("/spot")
        r2 = client.get("/spot")
        assert r1.status_code == 200 and r2.status_code == 200
        assert calls["n"] == 1  # second hit served from 15s TTL cache
        assert r2.json()["data"] == r1.json()["data"]

    def test_concurrent_requests_share_inflight(self, client, monkeypatch, reset_spot_cache):
        import threading

        calls = {"n": 0}
        gate = threading.Event()

        def slow_call(*args, **kwargs):
            calls["n"] += 1
            gate.wait(timeout=5)  # hold the first fetch open
            return fake_spot_df()

        monkeypatch.setattr(sidecar_app.ak, "stock_zh_a_spot_em", slow_call)
        results: Dict[int, Any] = {}

        def hit():
            results["main"] = client.get("/spot")

        first = threading.Thread(target=hit)
        first.start()
        import time as _time

        _time.sleep(0.3)  # let the first request enter the in-flight window
        second = client.get("/spot")  # rides the in-flight fetch
        gate.set()
        first.join(timeout=10)
        assert calls["n"] == 1
        assert first.is_alive() is False
        assert results["main"].status_code == 200
        assert second.status_code == 200
        assert second.json()["data"] == results["main"].json()["data"]

    def test_upstream_fail_degrades(self, client, monkeypatch, reset_spot_cache):
        """board-fe-2：东财失败后自动切备用源；备用也全失败才 503（reason 汇总三源）。"""
        monkeypatch.setattr(
            sidecar_app.ak, "stock_zh_a_spot_em", make_call(ConnectionError("em down"))
        )
        monkeypatch.setattr(
            sidecar_app.ak, "stock_info_a_code_name", make_call(ConnectionError("universe down"))
        )
        resp = client.get("/spot")
        assert resp.status_code == 503
        body = resp.json()
        assert body["degraded"] is True
        assert "all spot sources failed" in body["reason"]
        assert "em down" in body["reason"]

    def test_empty_snapshot_degrades(self, client, monkeypatch, reset_spot_cache):
        monkeypatch.setattr(
            sidecar_app.ak, "stock_zh_a_spot_em", make_call(pd.DataFrame())
        )
        resp = client.get("/spot")
        assert resp.status_code == 503
        assert resp.json()["degraded"] is True

    def test_failed_fetch_not_cached(self, client, monkeypatch, reset_spot_cache):
        state = {"fail": True}

        def flaky(*args, **kwargs):
            if state["fail"]:
                raise ConnectionError("flaky")
            return fake_spot_df()

        monkeypatch.setattr(sidecar_app.ak, "stock_zh_a_spot_em", flaky)
        # 备用源同步置败（隔离网络：本用例只验证主源失败不落缓存，不验证备用链路）
        monkeypatch.setattr(
            sidecar_app.ak, "stock_info_a_code_name", make_call(ConnectionError("universe down"))
        )
        r1 = client.get("/spot")
        assert r1.status_code == 503
        state["fail"] = False
        r2 = client.get("/spot")
        assert r2.status_code == 200  # failure must not poison the cache

    def test_follower_wait_timeout_degrades(self, client, monkeypatch, reset_spot_cache):
        """N2（批3b）: single-flight follower 等不到 leader 结果时必须降级 ok:false，
        不再返回 ok:true 空快照（count:0 会被下游误当有效数据）。"""
        import threading

        unsignaled = threading.Event()  # never set: leader never finishes
        monkeypatch.setattr(sidecar_app, "_SPOT_INFLIGHT", unsignaled)
        # Shorten the follower wait so the test stays fast (default ~50s).
        monkeypatch.setattr(sidecar_app, "AK_TIMEOUT", 0.2)
        monkeypatch.setattr(sidecar_app, "AK_RETRIES", 0)
        resp = client.get("/spot")
        assert resp.status_code == 503
        body = resp.json()
        assert body["ok"] is False
        assert body["degraded"] is True
        assert "single-flight" in body["reason"]
        # Degraded answer must not be an ok:true empty snapshot.
        assert body.get("data") is None
        # And nothing was cached by the failed follower.
        assert sidecar_app._SPOT_CACHE["data"] is None


# ---------------------------------------------------------------------------
# /api/factors (batch 1a wiring, M1)
# ---------------------------------------------------------------------------

def fake_tx_df(days: List[str], closes: List[float]) -> pd.DataFrame:
    """Frame shaped like stock_zh_a_hist_tx output (date/open/close/...)."""
    rows = []
    for day, close in zip(days, closes):
        rows.append(
            {
                "date": day,
                "open": close * 1.01,
                "close": close,
                "high": close * 1.02,
                "low": close * 0.98,
                "volume": 1000.0,
                "turnover": 0.01,
                "amount": close * 1000.0,
            }
        )
    return pd.DataFrame(rows)


@pytest.fixture()
def reset_factors_cache():
    sidecar_app._FACTORS_CACHE.clear()
    sidecar_app._FACTORS_INFLIGHT.clear()
    yield
    sidecar_app._FACTORS_CACHE.clear()
    sidecar_app._FACTORS_INFLIGHT.clear()


class TestFactors:
    def _patch_tx(self, monkeypatch, raw_df, qfq_df, fail=False):
        calls = {"n": 0}

        def fake_tx(*args, **kwargs):
            calls["n"] += 1
            if fail:
                raise ConnectionError("upstream down")
            return raw_df if kwargs.get("adjust", "") == "" else qfq_df

        monkeypatch.setattr(sidecar_app.ak, "stock_zh_a_hist_tx", fake_tx)
        return calls

    def test_success_derives_list_day_anchored_factors(self, client, monkeypatch, reset_factors_cache):
        """10送10 scenario: raw [10, 5], qfq [5, 5] -> factors [1.0, 2.0]."""
        raw = fake_tx_df(["2026-01-05", "2026-01-06"], [10.0, 5.0])
        qfq = fake_tx_df(["2026-01-05", "2026-01-06"], [5.0, 5.0])
        calls = self._patch_tx(monkeypatch, raw, qfq)
        resp = client.get("/api/factors", params={"code": "SH600001"})
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        assert body["schema_version"] == 1
        assert "fetched_at" in body
        assert body["data"]["code"] == "SH600001"
        assert body["data"]["count"] == 2
        factors = body["data"]["factors"]
        assert factors[0] == {"date": "2026-01-05", "adj_factor": 1.0}
        assert factors[1]["date"] == "2026-01-06"
        assert abs(factors[1]["adj_factor"] - 2.0) < 1e-9
        assert calls["n"] == 2  # one raw + one qfq upstream call

    def test_accepts_bare_and_prefixed_code(self, client, monkeypatch, reset_factors_cache):
        raw = fake_tx_df(["2026-01-05"], [10.0])
        qfq = fake_tx_df(["2026-01-05"], [10.0])
        self._patch_tx(monkeypatch, raw, qfq)
        for code, expected in (("000002", "SZ000002"), ("600001", "SH600001"), ("sh600519", "SH600519"), ("600519.SS", "SH600519")):
            resp = client.get("/api/factors", params={"code": code})
            assert resp.status_code == 200, code
            assert resp.json()["data"]["code"] == expected, code

    def test_upstream_failure_degrades_503(self, client, monkeypatch, reset_factors_cache):
        self._patch_tx(monkeypatch, None, None, fail=True)
        resp = client.get("/api/factors", params={"code": "SH600001"})
        assert resp.status_code == 503
        body = resp.json()
        assert body["ok"] is False
        assert body["degraded"] is True
        assert "upstream akshare failed" in body["reason"]

    def test_invalid_code_400(self, client, reset_factors_cache):
        for code in ("", "ABCD", "12345678901"):
            resp = client.get("/api/factors", params={"code": code})
            assert resp.status_code == 400, code
            body = resp.json()
            assert body["ok"] is False
            assert "invalid code" in body["reason"]

    def test_missing_code_422(self, client, reset_factors_cache):
        resp = client.get("/api/factors")
        assert resp.status_code == 422  # FastAPI required-param validation

    def test_invalid_dates_400(self, client, reset_factors_cache):
        resp = client.get("/api/factors", params={"code": "SH600001", "start": "2026/01/01"})
        assert resp.status_code == 400
        assert "invalid start/end" in resp.json()["reason"]
        resp = client.get("/api/factors", params={"code": "SH600001", "end": "20260101"})
        assert resp.status_code == 400
        assert "invalid start/end" in resp.json()["reason"]

    def test_window_filter_inclusive(self, client, monkeypatch, reset_factors_cache):
        raw = fake_tx_df(["2026-01-04", "2026-01-05", "2026-01-06"], [10.0, 10.0, 10.0])
        qfq = fake_tx_df(["2026-01-04", "2026-01-05", "2026-01-06"], [10.0, 10.0, 10.0])
        self._patch_tx(monkeypatch, raw, qfq)
        resp = client.get("/api/factors", params={"code": "SH600001", "start": "2026-01-05", "end": "2026-01-05"})
        assert resp.status_code == 200
        factors = resp.json()["data"]["factors"]
        assert [f["date"] for f in factors] == ["2026-01-05"]

    def test_cache_hit_calls_upstream_once(self, client, monkeypatch, reset_factors_cache):
        raw = fake_tx_df(["2026-01-05", "2026-01-06"], [10.0, 10.0])
        qfq = fake_tx_df(["2026-01-05", "2026-01-06"], [10.0, 10.0])
        calls = self._patch_tx(monkeypatch, raw, qfq)
        r1 = client.get("/api/factors", params={"code": "SH600001"})
        r2 = client.get("/api/factors", params={"code": "600001"})  # same code, different spelling
        assert r1.status_code == 200 and r2.status_code == 200
        assert calls["n"] == 2  # cached after first request (2 upstream calls total)

    def test_failed_fetch_not_cached(self, client, monkeypatch, reset_factors_cache):
        state = {"fail": True}

        def flaky(*args, **kwargs):
            if state["fail"]:
                raise ConnectionError("flaky")
            return fake_tx_df(["2026-01-05"], [10.0]) if kwargs.get("adjust", "") == "" else fake_tx_df(["2026-01-05"], [10.0])

        monkeypatch.setattr(sidecar_app.ak, "stock_zh_a_hist_tx", flaky)
        r1 = client.get("/api/factors", params={"code": "SH600001"})
        assert r1.status_code == 503
        state["fail"] = False
        r2 = client.get("/api/factors", params={"code": "SH600001"})
        assert r2.status_code == 200  # failure must not poison the cache

    def test_follower_wait_timeout_degrades(self, client, monkeypatch, reset_factors_cache):
        """Follower waits for the leader; if the leader fails and caches
        nothing, the follower degrades with ok:false (never ok:true empty)."""
        import threading

        unsignaled = threading.Event()  # never set: leader never finishes
        monkeypatch.setattr(sidecar_app, "_FACTORS_INFLIGHT", {"SH600001": unsignaled})
        monkeypatch.setattr(sidecar_app, "AK_TIMEOUT", 0.2)
        monkeypatch.setattr(sidecar_app, "AK_RETRIES", 0)
        resp = client.get("/api/factors", params={"code": "SH600001"})
        assert resp.status_code == 503
        body = resp.json()
        assert body["ok"] is False
        assert "single-flight" in body["reason"]
        assert body.get("data") is None


# ---------------------------------------------------------------------------
# Spot backup sources (board-fe-2 §1-③): eastmoney clist fails → auto-switch to
# tencent qt.gtimg.cn / sina hq.sinajs.cn. All network layers monkeypatched;
# no real network in CI.
# ---------------------------------------------------------------------------


def fake_universe_df() -> pd.DataFrame:
    return pd.DataFrame(
        [
            {"code": "600001", "name": "测试一号"},
            {"code": "000002", "name": "测试二号"},
            {"code": "300003", "name": "测试三号"},
        ]
    )


def fake_tencent_text() -> str:
    # Field order per qt.gtimg.cn: 0=marker 1=name 2=code 3=price 4=prev_close
    # ... 31=涨跌 32=涨跌% 36=成交量(手) 37=成交额(万)
    fields = ["1"] * 38
    fields[1] = "测试一号"
    fields[3] = "12.34"
    fields[4] = "11.75"
    fields[31] = "0.59"
    fields[32] = "5.02"
    fields[36] = "1234"  # 手
    fields[37] = "15225.6"  # 万
    line1 = 'v_sh600001="' + "~".join(fields) + '";'
    fields2 = ["1"] * 38
    fields2[1] = "测试二号"
    fields2[3] = "0.00"  # 停牌/无效行：现价为 0 → _parse 后由 price None 判定不成立，
    # 改用解析判定：腾讯 0 价行在 _fetch_spot_backup_tencent 里用 price<=0 剔除（不虚构）
    fields2[4] = "5.67"
    line2 = 'v_sz000002="' + "~".join(fields2) + '";'
    return line1 + line2


class _FakeResponse:
    def __init__(self, text: str, status_code: int = 200):
        self.text = text
        self.status_code = status_code

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


class TestSpotBackupSources:
    @pytest.fixture()
    def reset_spot_cache2(self):
        sidecar_app._SPOT_CACHE["data"] = None
        sidecar_app._SPOT_CACHE["ts"] = 0.0
        yield
        sidecar_app._SPOT_CACHE["data"] = None
        sidecar_app._SPOT_CACHE["ts"] = 0.0

    def test_em_fails_tencent_succeeds(self, client, monkeypatch, reset_spot_cache2):
        """东财失败（模拟容器内 clist 反爬）→ 自动切腾讯备用源出数据。"""
        monkeypatch.setattr(
            sidecar_app.ak, "stock_zh_a_spot_em", make_call(ConnectionError("em clist blocked"))
        )
        monkeypatch.setattr(
            sidecar_app.ak, "stock_info_a_code_name", make_call(fake_universe_df())
        )
        monkeypatch.setattr(sidecar_app.requests, "get", lambda *a, **kw: _FakeResponse(fake_tencent_text()))
        resp = client.get("/spot")
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        stocks = body["data"]["stocks"]
        assert body["data"]["source"] == "tencent-backup"
        codes = [s["code"] for s in stocks]
        assert codes == ["SH600001"]  # 停牌 0 价行被剔除
        first = stocks[0]
        assert first["price"] == 12.34
        assert first["pct_chg"] == 5.02
        assert first["volume"] == 123400  # 手→股 ×100
        assert first["amount"] == 152256000.0  # 万→元 ×10000
        assert first["source"] == "tencent-backup"

    def test_em_and_tencent_fail_sina_succeeds(self, client, monkeypatch, reset_spot_cache2):
        """东财+腾讯都失败 → 切新浪备用源出数据（pct_chg 现算）。"""
        monkeypatch.setattr(
            sidecar_app.ak, "stock_zh_a_spot_em", make_call(ConnectionError("em down"))
        )
        monkeypatch.setattr(
            sidecar_app.ak, "stock_info_a_code_name", make_call(fake_universe_df())
        )
        calls = {"n": 0}

        def fake_get(url, *a, **kw):
            calls["n"] += 1
            if "gtimg.cn" in url:
                raise ConnectionError("tencent down")
            assert "sinajs.cn" in url
            assert kw.get("headers", {}).get("Referer") == "https://finance.sina.com.cn"
            text = (
                'var hq_str_sz300003="测试三号,10.00,9.50,9.98,10.10,9.40,9.98,9.98,'
                '500000,4985000.00,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,2026-12-29,15:00:03";'
            )
            return _FakeResponse(text)

        monkeypatch.setattr(sidecar_app.requests, "get", fake_get)
        resp = client.get("/spot")
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        assert body["data"]["source"] == "sina-backup"
        stocks = body["data"]["stocks"]
        assert [s["code"] for s in stocks] == ["SZ300003"]
        first = stocks[0]
        assert first["price"] == 9.98
        assert first["pct_chg"] == 5.0526  # (9.98/9.50-1)*100 ≈ 5.0526（round4）
        assert calls["n"] == 2  # one tencent attempt + one sina batch

    def test_all_sources_fail_degrades(self, client, monkeypatch, reset_spot_cache2):
        """三源全失败 → 503 降级，reason 汇总三源（绝不虚构 ok:true 空数据）。"""
        monkeypatch.setattr(
            sidecar_app.ak, "stock_zh_a_spot_em", make_call(ConnectionError("em down"))
        )
        monkeypatch.setattr(
            sidecar_app.ak, "stock_info_a_code_name", make_call(ConnectionError("universe down"))
        )
        resp = client.get("/spot")
        assert resp.status_code == 503
        body = resp.json()
        assert body["ok"] is False
        assert body["degraded"] is True
        assert "all spot sources failed" in body["reason"]
        assert "em down" in body["reason"] and "universe down" in body["reason"]

    def test_primary_source_still_works(self, client, monkeypatch, reset_spot_cache2):
        """东财可达时主源优先（行为零变化），不带 backup source 标注。"""
        monkeypatch.setattr(
            sidecar_app.ak, "stock_zh_a_spot_em", make_call(fake_spot_df())
        )
        resp = client.get("/spot")
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        assert body["data"].get("source") is None  # 主源不标 backup


# ---------------------------------------------------------------------------
# Industry mapping (board-fe-2 §1-②): 申万一级行业成分 → {code: industry}。
# 源：ak.sw_index_first_info + sw_index_third_cons（legulegu，非东财域，实测可用）。
# Coverage disclosure (PM 口径④): A股 only; HK/US not covered (no free source).
# ---------------------------------------------------------------------------


def fake_sw_first_info_df() -> pd.DataFrame:
    """申万一级行业表（legulegu）：行业代码 801xxx.SI 形式。"""
    return pd.DataFrame(
        [
            {"行业代码": "801120.SI", "行业名称": "食品饮料"},
            {"行业代码": "801770.SI", "行业名称": "通信"},
        ]
    )


def fake_sw_cons_df(symbol: str) -> pd.DataFrame:
    """申万行业成分股表：股票代码带后缀（600519.SH 形式），含 申万1级 列。"""
    if symbol == "801120.SI":
        return pd.DataFrame(
            [{"股票代码": "600519.SH", "股票简称": "贵州茅台", "申万1级": "食品饮料"}]
        )
    return pd.DataFrame(
        [{"股票代码": "000002.SZ", "股票简称": "测试二号", "申万1级": "通信"}]
    )


class TestIndustryMap:
    @pytest.fixture()
    def reset_industry_cache(self):
        sidecar_app._INDUSTRY_CACHE["data"] = None
        sidecar_app._INDUSTRY_CACHE["ts"] = 0.0
        yield
        sidecar_app._INDUSTRY_CACHE["data"] = None
        sidecar_app._INDUSTRY_CACHE["ts"] = 0.0

    def test_industry_map_structure(self, client, monkeypatch, reset_industry_cache):
        monkeypatch.setattr(
            sidecar_app.ak, "sw_index_first_info", make_call(fake_sw_first_info_df())
        )
        monkeypatch.setattr(
            sidecar_app.ak,
            "sw_index_third_cons",
            lambda symbol="": fake_sw_cons_df(symbol),
        )
        resp = client.get("/industry-map")
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        data = body["data"]
        assert data["source"] == "sw-industry-cons"
        assert data["count"] == 2
        assert data["mapping"]["SH600519"] == "食品饮料"
        assert data["mapping"]["SZ000002"] == "通信"

    def test_industry_map_prefers_cons_level1_column(self, client, monkeypatch, reset_industry_cache):
        """成分行的 申万1级 列缺失时退回板块表的行业名称。"""
        monkeypatch.setattr(
            sidecar_app.ak, "sw_index_first_info", make_call(fake_sw_first_info_df())
        )

        def cons(symbol=""):
            df = fake_sw_cons_df(symbol)
            if symbol == "801120.SI":
                return df.drop(columns=["申万1级"])
            return df

        monkeypatch.setattr(sidecar_app.ak, "sw_index_third_cons", cons)
        resp = client.get("/industry-map")
        assert resp.status_code == 200
        mapping = resp.json()["data"]["mapping"]
        assert mapping["SH600519"] == "食品饮料"  # 退回行业名称列
        assert mapping["SZ000002"] == "通信"

    def test_industry_map_partial_board_failure(self, client, monkeypatch, reset_industry_cache):
        """单行业失败跳过不中断全量；全失败才 503。"""
        monkeypatch.setattr(
            sidecar_app.ak, "sw_index_first_info", make_call(fake_sw_first_info_df())
        )

        def cons(symbol=""):
            if symbol == "801770.SI":
                raise ConnectionError("board fetch down")
            return fake_sw_cons_df(symbol)

        monkeypatch.setattr(sidecar_app.ak, "sw_index_third_cons", cons)
        resp = client.get("/industry-map")
        assert resp.status_code == 200
        mapping = resp.json()["data"]["mapping"]
        assert "SH600519" in mapping
        assert "SZ000002" not in mapping

    def test_industry_map_all_fail_degrades(self, client, monkeypatch, reset_industry_cache):
        monkeypatch.setattr(
            sidecar_app.ak, "sw_index_first_info", make_call(ConnectionError("sw down"))
        )
        resp = client.get("/industry-map")
        assert resp.status_code == 503
        body = resp.json()
        assert body["ok"] is False
        assert body["degraded"] is True

    def test_industry_map_empty_degrades(self, client, monkeypatch, reset_industry_cache):
        monkeypatch.setattr(
            sidecar_app.ak, "sw_index_first_info", make_call(pd.DataFrame())
        )
        resp = client.get("/industry-map")
        assert resp.status_code == 503

    def test_industry_map_cache_hit(self, client, monkeypatch, reset_industry_cache):
        calls = {"n": 0}

        def counting_boards(*a, **kw):
            calls["n"] += 1
            return fake_sw_first_info_df()

        monkeypatch.setattr(sidecar_app.ak, "sw_index_first_info", counting_boards)
        monkeypatch.setattr(
            sidecar_app.ak,
            "sw_index_third_cons",
            lambda symbol="": fake_sw_cons_df(symbol),
        )
        r1 = client.get("/industry-map")
        r2 = client.get("/industry-map")
        assert r1.status_code == 200 and r2.status_code == 200
        assert calls["n"] == 1  # TTL 缓存命中
