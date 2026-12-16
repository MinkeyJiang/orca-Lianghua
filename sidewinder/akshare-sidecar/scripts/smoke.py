#!/usr/bin/env python3
"""Manual smoke test against the real akshare network - NOT for CI.

Starts nothing: it calls the same helper functions app.py uses
(_call_akshare + akshare functions) against the live Eastmoney endpoints.
Run from this directory:

    .venv/bin/python scripts/smoke.py            # today + a recent trading day
    .venv/bin/python scripts/smoke.py 20261215   # a specific date
"""

from __future__ import annotations

import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import akshare as ak  # noqa: E402

import app  # noqa: E402


def _fmt(value) -> str:
    if isinstance(value, float):
        return f"{value:.4f}"
    return str(value)


def show(title: str, fn, *args) -> bool:
    try:
        result = fn(*args)
    except Exception as exc:  # noqa: BLE001 - we want to print and continue
        print(f"[FAIL] {title}: upstream error: {type(exc).__name__}: {exc}")
        return False
    summary = _summarize(result)
    print(f"[ OK ] {title}: {summary}")
    return True


def _summarize(result) -> str:
    if isinstance(result, pd.DataFrame):
        return f"{len(result)} rows, columns={list(result.columns)[:8]}"
    if isinstance(result, dict):
        keys = ", ".join(f"{k}={_fmt(v)}" for k, v in list(result.items())[:6])
        return f"dict({keys}...)"
    return type(result).__name__


import pandas as pd  # noqa: E402


def main() -> int:
    date = sys.argv[1] if len(sys.argv) > 1 else None
    if date is None:
        # Walk back up to 10 days to find a likely recent trading day.
        probe = datetime.now().date()
        for _ in range(10):
            if probe.weekday() < 5:  # Mon-Fri heuristic; upstream validates
                date = probe.strftime("%Y%m%d")
                break
            probe = probe.replace(day=probe.day - 1)
    print(f"smoke test date: {date}")
    print(f"akshare version: {ak.__version__}")
    app.AK_TIMEOUT = 30.0

    results = []
    results.append(show(
        "stock_zt_pool_em (limit-pool)",
        lambda: ak.stock_zt_pool_em(date=date),
    ))
    results.append(show(
        "stock_zt_pool_zbgc_em (break-rate)",
        lambda: ak.stock_zt_pool_zbgc_em(date=date),
    ))
    results.append(show(
        "stock_board_industry_name_em (theme-map)",
        lambda: ak.stock_board_industry_name_em(),
    ))
    results.append(show(
        "limit-height derivation",
        lambda: app._compute_limit_height(ak.stock_zt_pool_em(date=date), date),
    ))
    results.append(show(
        "break-rate derivation",
        lambda: app._compute_break_rate(
            ak.stock_zt_pool_zbgc_em(date=date), date
        ),
    ))
    results.append(show(
        "theme-map derivation",
        lambda: app._compute_theme_map(ak.stock_board_industry_name_em()),
    ))

    passed = sum(results)
    print(f"\n{passed}/{len(results)} checks succeeded")
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
