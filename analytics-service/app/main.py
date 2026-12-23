"""Moderator-only dashboard backed by internal Prometheus and Alertmanager APIs."""

from __future__ import annotations

import asyncio
import hmac
import logging
import os
import time
from collections.abc import Mapping
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
from fastapi import Depends, FastAPI, HTTPException, Query, Request, status
from pydantic import BaseModel, Field

from app import clickhouse, collector, history
from app.clients import fetch_listings_summary, fetch_users_summary
from app.docker_logs import LogsUnavailable, UnknownService, fetch_service_logs
from app.metrics import MONITORED_SERVICES, build_service_rows, matrix_series, page_visits, per_service_instant
from shared.observability import instrument_app

SERVICE_NAME = "analytics-service"
GATEWAY_SECRET = os.environ.get("GATEWAY_SHARED_SECRET", "")
PROMETHEUS_URL = os.environ.get("PROMETHEUS_URL", "http://prometheus:9090").rstrip("/")
ALERTMANAGER_URL = os.environ.get("ALERTMANAGER_URL", "http://alertmanager:9093").rstrip("/")
ALERTMANAGER_WEBHOOK_TOKEN_FILE = "/run/secrets/alertmanager_webhook_token"
_NAVIGATION_PAGES = frozenset({
    "index.html", "catalog.html", "listing.html", "favorites.html", "my-listings.html",
    "profile.html", "moderation-queue.html", "moderation-detail.html", "blacklist.html",
    "moderator-profile.html", "moderator-favorites.html", "messages.html", "analytics.html", "create-listing.html",
    "login.html", "registration.html",
})
logger = logging.getLogger(SERVICE_NAME)


class ClientNavigation(BaseModel):
    page: str = Field(min_length=1, max_length=40)
    duration_ms: float = Field(ge=0, le=120_000)


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.http = httpx.AsyncClient(timeout=httpx.Timeout(5.0, connect=2.0))
    collector_task = None
    if os.environ.get("CLICKHOUSE_PASSWORD"):
        # Snapshots are stored in ClickHouse; the collector runs in the background and never blocks the API.
        collector_task = asyncio.create_task(collector.snapshot_loop(app.state.http, PROMETHEUS_URL))
    try:
        yield
    finally:
        if collector_task is not None:
            collector_task.cancel()
        await app.state.http.aclose()


app = FastAPI(title="MieroVenture Analytics", version="1.0.0", lifespan=lifespan)
instrument_app(app, SERVICE_NAME)


async def require_gateway(request: Request) -> None:
    supplied = request.headers.get("X-Gateway-Token", "")
    if not GATEWAY_SECRET or not hmac.compare_digest(supplied, GATEWAY_SECRET):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="API Gateway required")


async def require_moderator(request: Request) -> None:
    if request.headers.get("X-Authenticated-User-Role") != "moderator":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Moderator role required")


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok", "service": SERVICE_NAME}


@app.post("/internal/alerts")
async def receive_alert(payload: dict[str, Any], request: Request) -> dict[str, str]:
    scheme, _, supplied = request.headers.get("Authorization", "").partition(" ")
    try:
        expected = (await asyncio.to_thread(Path(ALERTMANAGER_WEBHOOK_TOKEN_FILE).read_text, encoding="utf-8")).strip()
    except OSError:
        expected = ""
    if (
        not expected
        or scheme.lower() != "bearer"
        or not hmac.compare_digest(supplied, expected)
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Alertmanager authentication required")
    for alert in payload.get("alerts", []):
        labels = alert.get("labels") or {}
        logger.warning("Alertmanager notification %s", {
            "alert": str(labels.get("alertname", "unknown"))[:80],
            "severity": str(labels.get("severity", "unknown"))[:20],
            "service": str(labels.get("service", labels.get("job", "unknown")))[:80],
            "status": str(alert.get("status", payload.get("status", "unknown")))[:20],
        })
    return {"status": "accepted"}


@app.post("/api/v1/analytics/client-navigation", dependencies=[Depends(require_gateway)])
async def record_client_navigation(body: ClientNavigation, request: Request) -> dict[str, str]:
    if body.page not in _NAVIGATION_PAGES:
        raise HTTPException(status_code=422, detail="Unsupported page name")
    request.app.state.http_metrics.observe_navigation(body.page, body.duration_ms / 1000)
    return {"status": "accepted"}


async def _prometheus_query(request: Request, query: str) -> dict[str, Any]:
    try:
        response = await request.app.state.http.get(
            f"{PROMETHEUS_URL}/api/v1/query", params={"query": query}
        )
        response.raise_for_status()
        payload = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(status_code=503, detail="Metrics backend is unavailable") from exc
    if payload.get("status") != "success":
        raise HTTPException(status_code=503, detail="Metrics query failed")
    return payload["data"]


async def _prometheus_range(request: Request, query: str, minutes: int = 60) -> dict[str, Any]:
    end = int(time.time())
    start = end - minutes * 60
    try:
        response = await request.app.state.http.get(
            f"{PROMETHEUS_URL}/api/v1/query_range",
            params={"query": query, "start": start, "end": end, "step": 60},
        )
        response.raise_for_status()
        payload = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(status_code=503, detail="Metrics backend is unavailable") from exc
    if payload.get("status") != "success":
        raise HTTPException(status_code=503, detail="Metrics query failed")
    return payload["data"]


@app.get(
    "/api/v1/analytics/dashboard",
    dependencies=[Depends(require_gateway), Depends(require_moderator)],
)
async def dashboard(request: Request) -> dict[str, Any]:
    queries: Mapping[str, str] = {
        "request_rate": 'sum(rate(http_requests_total[5m]))',
        "error_rate": 'sum(rate(http_requests_total{status=~"5.."}[5m]))',
        "latency_p95": 'histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))',
        "client_navigation_p95": 'histogram_quantile(0.95, sum by (le) (rate(client_navigation_duration_seconds_bucket[5m])))',
    }
    names = list(queries)
    data = await asyncio.gather(*(_prometheus_query(request, queries[name]) for name in names))
    return {
        name: result.get("result", [])
        for name, result in zip(names, data, strict=True)
    } | {
        "request_rate_history": await _prometheus_range(
            request, 'sum(rate(http_requests_total[5m]))'
        ),
    }


@app.get(
    "/api/v1/analytics/services",
    dependencies=[Depends(require_gateway), Depends(require_moderator)],
)
async def services_overview(request: Request) -> dict[str, Any]:
    """Per-service RPS, 5xx share, p95 latency and up/down state, plus one-hour RPS series per service."""
    queries = {
        "request_rate": 'sum by (job) (rate(http_requests_total[5m]))',
        "error_rate": 'sum by (job) (rate(http_requests_total{status=~"5.."}[5m]))',
        "p95": 'histogram_quantile(0.95, sum by (job, le) (rate(http_request_duration_seconds_bucket[5m])))',
        "up": 'up',
    }
    names = list(queries)
    data = await asyncio.gather(*(_prometheus_query(request, queries[name]) for name in names))
    by_name = dict(zip(names, data, strict=True))
    rows = build_service_rows(
        request_rate=per_service_instant(by_name["request_rate"].get("result", [])),
        error_rate=per_service_instant(by_name["error_rate"].get("result", [])),
        p95_seconds=per_service_instant(by_name["p95"].get("result", [])),
        up=per_service_instant(by_name["up"].get("result", [])),
    )
    series_rows = await asyncio.gather(*(
        _prometheus_range(
            request,
            f'sum(rate(http_requests_total{{job="{name}"}}[5m]))',
            minutes=60,
        )
        for name in MONITORED_SERVICES
    ))
    for row, series in zip(rows, series_rows, strict=True):
        row["rps_series"] = matrix_series(series.get("result", []))
    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "services": rows,
    }


@app.get(
    "/api/v1/analytics/business",
    dependencies=[Depends(require_gateway), Depends(require_moderator)],
)
async def business_overview(
    request: Request,
    days: int = Query(default=30, ge=7, le=90),
) -> dict[str, Any]:
    """Users, listings, author share and page visits. Only aggregated counters leave this service."""
    users_task = fetch_users_summary(request.app.state.http, days)
    listings_task = fetch_listings_summary(request.app.state.http, days)
    visits_task = _prometheus_query(request, 'sum by (page) (client_navigation_duration_seconds_count)')
    results = await asyncio.gather(users_task, listings_task, visits_task, return_exceptions=True)
    users, listings, visits = results

    payload: dict[str, Any] = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "days": days,
        "users": None,
        "listings": None,
        "author_share_percent": None,
        "page_visits": [],
        "errors": {},
    }
    if isinstance(users, Exception):
        payload["errors"]["users"] = "Источник пользователей недоступен"
    else:
        payload["users"] = users
    if isinstance(listings, Exception):
        payload["errors"]["listings"] = "Источник объявлений недоступен"
    else:
        payload["listings"] = listings
    if not isinstance(users, Exception) and not isinstance(listings, Exception):
        total_users = users.get("total", 0)
        authors = listings.get("authors_publishing", 0)
        payload["author_share_percent"] = round(authors / total_users * 100, 2) if total_users else 0.0
    if isinstance(visits, Exception):
        payload["errors"]["visits"] = "Метрики посещений недоступны"
    else:
        payload["page_visits"] = page_visits(visits.get("result", []))
    return payload


@app.get(
    "/api/v1/analytics/services/{service}/logs",
    dependencies=[Depends(require_gateway), Depends(require_moderator)],
)
async def service_logs(
    request: Request,
    service: str,
    limit: int = Query(default=100, ge=10, le=200),
) -> dict[str, Any]:
    """Last log lines of one whitelisted service. The name is checked against MONITORED_SERVICES first."""
    if service not in MONITORED_SERVICES:
        raise HTTPException(status_code=404, detail="Unknown service")
    try:
        return await fetch_service_logs(request.app.state.http, service, limit)
    except UnknownService as exc:
        raise HTTPException(status_code=404, detail="Unknown service") from exc
    except LogsUnavailable as exc:
        raise HTTPException(status_code=503, detail="Log source is unavailable") from exc


@app.get(
    "/api/v1/analytics/history/services/{service}",
    dependencies=[Depends(require_gateway), Depends(require_moderator)],
)
async def service_history_endpoint(
    request: Request,
    service: str,
    days: int = Query(default=7, ge=1, le=365),
) -> dict[str, Any]:
    """Stored per-service snapshots from ClickHouse for the chosen period (whitelist-checked)."""
    try:
        rows = await history.service_history(request.app.state.http, service, days)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Unknown service") from exc
    except clickhouse.ClickHouseUnavailable as exc:
        raise HTTPException(status_code=503, detail="History storage is unavailable") from exc
    return {"service": service, "days": days, "points": rows}


@app.get(
    "/api/v1/analytics/history/business",
    dependencies=[Depends(require_gateway), Depends(require_moderator)],
)
async def business_history_endpoint(
    request: Request,
    days: int = Query(default=30, ge=1, le=365),
) -> dict[str, Any]:
    """Stored users and listings counters for the period, plus daily page visits."""
    try:
        points = await history.business_history(request.app.state.http, days)
        visits = await history.visits_history(request.app.state.http, days)
    except clickhouse.ClickHouseUnavailable as exc:
        raise HTTPException(status_code=503, detail="History storage is unavailable") from exc
    return {"days": days, "points": points, "page_visits_daily": visits}


@app.get(
    "/api/v1/analytics/alerts",
    dependencies=[Depends(require_gateway), Depends(require_moderator)],
)
async def alerts(request: Request) -> dict[str, Any]:
    try:
        response = await request.app.state.http.get(f"{ALERTMANAGER_URL}/api/v2/alerts")
        response.raise_for_status()
        items = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(status_code=503, detail="Alerting backend is unavailable") from exc
    return {"items": [
        {
            "name": item.get("labels", {}).get("alertname", "Alert"),
            "severity": item.get("labels", {}).get("severity", "warning"),
            "state": item.get("status", {}).get("state", "active"),
            "summary": item.get("annotations", {}).get("summary", ""),
            "started_at": item.get("startsAt"),
        }
        for item in items
    ]}