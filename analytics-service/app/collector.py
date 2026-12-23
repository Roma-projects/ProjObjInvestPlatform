"""Background collector: saves one dashboard snapshot to ClickHouse at a fixed interval.

Each source is read independently. If Prometheus, auth or listing is down, the other sources are
still written, and the failure is logged without any secret or user data. ClickHouse being down
never stops the API: the loop logs the error and tries again on the next tick.
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone
from typing import Any

import httpx

from app import clickhouse, snapshots
from app.clients import fetch_listings_summary, fetch_users_summary
from app.metrics import build_service_rows, page_visits, per_service_instant

logger = logging.getLogger("analytics-service.collector")

SNAPSHOT_INTERVAL_SECONDS = float(os.environ.get("ANALYTICS_SNAPSHOT_INTERVAL_SECONDS", "300"))
WINDOW_DAYS = int(os.environ.get("ANALYTICS_SNAPSHOT_WINDOW_DAYS", "30"))

PROMETHEUS_QUERIES: dict[str, str] = {
    "request_rate": "sum by (job) (rate(http_requests_total[5m]))",
    "error_rate": 'sum by (job) (rate(http_requests_total{status=~"5.."}[5m]))',
    "p95": "histogram_quantile(0.95, sum by (job, le) (rate(http_request_duration_seconds_bucket[5m])))",
    "up": "up",
}
VISITS_QUERY = "sum by (page) (client_navigation_duration_seconds_count)"


async def _prometheus_vector(client: httpx.AsyncClient, prometheus_url: str, query: str) -> list[dict[str, Any]]:
    response = await client.get(f"{prometheus_url}/api/v1/query", params={"query": query})
    response.raise_for_status()
    payload = response.json()
    if payload.get("status") != "success":
        raise RuntimeError("Prometheus query failed")
    return payload["data"].get("result", [])


async def collect_service_rows(
    client: httpx.AsyncClient, prometheus_url: str, captured_at: datetime,
) -> list[dict[str, Any]]:
    """Per-service rows from the same PromQL as the dashboard. Empty list when Prometheus is down."""
    results = await asyncio.gather(
        *(_prometheus_vector(client, prometheus_url, query) for query in PROMETHEUS_QUERIES.values()),
        return_exceptions=True,
    )
    if any(isinstance(item, Exception) for item in results):
        logger.warning("snapshot: prometheus service metrics unavailable")
        return []
    by_name = dict(zip(PROMETHEUS_QUERIES, results, strict=True))
    rows = build_service_rows(
        request_rate=per_service_instant(by_name["request_rate"]),
        error_rate=per_service_instant(by_name["error_rate"]),
        p95_seconds=per_service_instant(by_name["p95"]),
        up=per_service_instant(by_name["up"]),
    )
    return snapshots.service_rows(captured_at, rows)


async def collect_visit_rows(
    client: httpx.AsyncClient, prometheus_url: str, captured_at: datetime,
) -> list[dict[str, Any]]:
    try:
        result = await _prometheus_vector(client, prometheus_url, VISITS_QUERY)
    except Exception:
        logger.warning("snapshot: prometheus page visits unavailable")
        return []
    return snapshots.visit_rows(captured_at, page_visits(result))


async def collect_business_row(
    client: httpx.AsyncClient, captured_at: datetime,
) -> list[dict[str, Any]]:
    users_result, listings_result = await asyncio.gather(
        fetch_users_summary(client, WINDOW_DAYS),
        fetch_listings_summary(client, WINDOW_DAYS),
        return_exceptions=True,
    )
    if isinstance(users_result, Exception) or isinstance(listings_result, Exception):
        logger.warning("snapshot: business summary unavailable (users=%s listings=%s)",
                       isinstance(users_result, Exception), isinstance(listings_result, Exception))
        return []
    return [snapshots.business_row(captured_at, WINDOW_DAYS, users_result, listings_result)]


async def run_snapshot(client: httpx.AsyncClient, prometheus_url: str, now: datetime | None = None) -> dict[str, int]:
    """Collect every source once and insert it. Returns the number of rows written per table."""
    captured_at = now or datetime.now(timezone.utc)
    service = await collect_service_rows(client, prometheus_url, captured_at)
    visits = await collect_visit_rows(client, prometheus_url, captured_at)
    business = await collect_business_row(client, captured_at)
    written = {
        snapshots.SERVICE_TABLE: await clickhouse.insert_rows(client, snapshots.SERVICE_TABLE, service),
        snapshots.PAGE_TABLE: await clickhouse.insert_rows(client, snapshots.PAGE_TABLE, visits),
        snapshots.BUSINESS_TABLE: await clickhouse.insert_rows(client, snapshots.BUSINESS_TABLE, business),
    }
    return written


async def ensure_schema(client: httpx.AsyncClient) -> None:
    for statement in snapshots.DDL_STATEMENTS:
        await clickhouse.execute(client, statement)


async def snapshot_loop(
    client: httpx.AsyncClient,
    prometheus_url: str,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> None:
    """Run forever. Errors are logged (type only) and the loop continues on the next interval."""
    while True:
        try:
            await ensure_schema(client)
            written = await run_snapshot(client, prometheus_url)
            logger.info("snapshot written rows=%s", written)
        except clickhouse.ClickHouseUnavailable:
            logger.warning("snapshot skipped: ClickHouse unavailable")
        except Exception as exc:  # keep the collector alive whatever happens
            logger.error("snapshot failed: %s", type(exc).__name__)
        await sleep(SNAPSHOT_INTERVAL_SECONDS)


__all__ = ["run_snapshot", "snapshot_loop", "ensure_schema"]
