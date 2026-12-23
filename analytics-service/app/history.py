"""Read stored snapshots back for charts and exports (moderator only, parameterised SQL).

The period is passed as a ClickHouse query parameter ``{days:UInt16}``, and the service name is
checked against the monitored whitelist before it reaches the database.
"""

from __future__ import annotations

from typing import Any

import httpx

from app import clickhouse, snapshots
from app.metrics import MONITORED_SERVICES

MAX_HISTORY_DAYS = 365


def service_history_sql() -> str:
    return (
        "SELECT toString(captured_at) AS at, service, up, requests_per_second, "
        "error_rate_percent, p95_ms "
        f"FROM {snapshots.SERVICE_TABLE} "
        "WHERE captured_at >= now() - toIntervalDay({days:UInt16}) "
        "AND service = {service:String} "
        "ORDER BY captured_at"
    )


def business_history_sql() -> str:
    return (
        "SELECT toString(captured_at) AS at, window_days, users_total, users_new_in_window, "
        "listings_published, listings_on_moderation, listings_rejected, "
        "authors_publishing, authors_total "
        f"FROM {snapshots.BUSINESS_TABLE} "
        "WHERE captured_at >= now() - toIntervalDay({days:UInt16}) "
        "ORDER BY captured_at"
    )


def visits_history_sql() -> str:
    return (
        "SELECT toString(toStartOfDay(captured_at)) AS day, page, sum(visits) AS visits "
        f"FROM {snapshots.PAGE_TABLE} "
        "WHERE captured_at >= now() - toIntervalDay({days:UInt16}) "
        "GROUP BY day, page ORDER BY day, page"
    )


def check_days(days: int) -> int:
    if not 1 <= days <= MAX_HISTORY_DAYS:
        raise ValueError("days out of range")
    return days


def check_service(service: str) -> str:
    if service not in MONITORED_SERVICES:
        raise ValueError("service not monitored")
    return service


async def service_history(client: httpx.AsyncClient, service: str, days: int) -> list[dict[str, Any]]:
    rows = await clickhouse.select_rows(
        client, service_history_sql(),
        {"days": str(check_days(days)), "service": check_service(service)},
    )
    return rows


async def business_history(client: httpx.AsyncClient, days: int) -> list[dict[str, Any]]:
    return await clickhouse.select_rows(client, business_history_sql(), {"days": str(check_days(days))})


async def visits_history(client: httpx.AsyncClient, days: int) -> list[dict[str, Any]]:
    return await clickhouse.select_rows(client, visits_history_sql(), {"days": str(check_days(days))})
