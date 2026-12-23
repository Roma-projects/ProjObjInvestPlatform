"""Moderator-only dashboard backed by internal Prometheus and Alertmanager APIs."""

from __future__ import annotations

import asyncio
import hmac
import logging
import os
import time
from collections.abc import Mapping
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request, status
from pydantic import BaseModel, Field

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
    yield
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