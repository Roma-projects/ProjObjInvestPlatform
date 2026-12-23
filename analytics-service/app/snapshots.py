"""Pure functions that turn one dashboard collection into ClickHouse rows.

Rows contain only aggregated numbers and page names. No user identifiers, emails, prices or
listing contents are ever written here: the sources already return counters only.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from datetime import datetime, timezone
from typing import Any

SCHEMA_VERSION = 1

DDL_STATEMENTS: tuple[str, ...] = (
    """
    CREATE TABLE IF NOT EXISTS service_metric_snapshots (
        captured_at DateTime('UTC'),
        service LowCardinality(String),
        up UInt8,
        requests_per_second Float64,
        error_rate_percent Float64,
        p95_ms Nullable(Float64),
        schema_version UInt8
    )
    ENGINE = MergeTree
    PARTITION BY toYYYYMM(captured_at)
    ORDER BY (service, captured_at)
    TTL captured_at + INTERVAL 365 DAY
    """,
    """
    CREATE TABLE IF NOT EXISTS page_visit_snapshots (
        captured_at DateTime('UTC'),
        page LowCardinality(String),
        visits UInt64,
        schema_version UInt8
    )
    ENGINE = MergeTree
    PARTITION BY toYYYYMM(captured_at)
    ORDER BY (page, captured_at)
    TTL captured_at + INTERVAL 365 DAY
    """,
    """
    CREATE TABLE IF NOT EXISTS business_snapshots (
        captured_at DateTime('UTC'),
        window_days UInt16,
        users_total UInt64,
        users_new_in_window UInt64,
        listings_published UInt64,
        listings_on_moderation UInt64,
        listings_rejected UInt64,
        authors_publishing UInt64,
        authors_total UInt64,
        schema_version UInt8
    )
    ENGINE = MergeTree
    PARTITION BY toYYYYMM(captured_at)
    ORDER BY (captured_at)
    TTL captured_at + INTERVAL 365 DAY
    """,
)

SERVICE_TABLE = "service_metric_snapshots"
PAGE_TABLE = "page_visit_snapshots"
BUSINESS_TABLE = "business_snapshots"


def _as_int(value: Any) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def _as_float(value: Any) -> float:
    try:
        return float(value or 0.0)
    except (TypeError, ValueError):
        return 0.0


def service_rows(captured_at: datetime, service_rows_: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """One row per monitored service from build_service_rows() output."""
    stamp = _timestamp(captured_at)
    rows: list[dict[str, Any]] = []
    for item in service_rows_:
        p95 = item.get("p95_ms")
        rows.append({
            "captured_at": stamp,
            "service": str(item.get("service", ""))[:80],
            "up": 1 if item.get("up") else 0,
            "requests_per_second": _as_float(item.get("requests_per_second")),
            "error_rate_percent": _as_float(item.get("error_rate_percent")),
            "p95_ms": None if p95 is None else _as_float(p95),
            "schema_version": SCHEMA_VERSION,
        })
    return rows


def visit_rows(captured_at: datetime, visits: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """One row per page from page_visits() output. Unknown page names are kept as text, length-limited."""
    stamp = _timestamp(captured_at)
    return [
        {
            "captured_at": stamp,
            "page": str(item.get("page", ""))[:40],
            "visits": _as_int(item.get("visits")),
            "schema_version": SCHEMA_VERSION,
        }
        for item in visits
        if item.get("page")
    ]


def business_row(
    captured_at: datetime,
    window_days: int,
    users: Mapping[str, Any],
    listings: Mapping[str, Any],
) -> dict[str, Any]:
    """One aggregated row from the auth users summary and the listing summary (counters only).

    Keys match the internal endpoints: auth returns total / registered_in_window and listing
    returns by_status / authors_publishing / authors_total.
    """
    by_status = listings.get("by_status") or {}
    return {
        "captured_at": _timestamp(captured_at),
        "window_days": _as_int(window_days),
        "users_total": _as_int(users.get("total")),
        "users_new_in_window": _as_int(users.get("registered_in_window")),
        "listings_published": _as_int(by_status.get("published")),
        "listings_on_moderation": _as_int(by_status.get("on_moderation")),
        "listings_rejected": _as_int(by_status.get("rejected")),
        "authors_publishing": _as_int(listings.get("authors_publishing")),
        "authors_total": _as_int(listings.get("authors_total")),
        "schema_version": SCHEMA_VERSION,
    }


def _timestamp(value: datetime) -> str:
    """ClickHouse DateTime accepts 'YYYY-MM-DD hh:mm:ss' in UTC for JSONEachRow."""
    aware = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    return aware.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
