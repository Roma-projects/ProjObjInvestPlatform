"""Low-cardinality HTTP metrics and privacy-safe JSON request logging."""

from __future__ import annotations

import json
import logging
import sys
import time
from collections import defaultdict
from threading import Lock
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import Response

_BUCKETS = (0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0)
_PAGE_NAMES = frozenset({
    "index.html", "catalog.html", "listing.html", "favorites.html", "my-listings.html",
    "profile.html", "moderation-queue.html", "moderation-detail.html", "blacklist.html",
    "moderator-profile.html", "moderator-favorites.html", "messages.html", "analytics.html", "create-listing.html",
    "login.html", "registration.html",
})
_GATEWAY_SEGMENTS = frozenset({
    "api", "v1", "auth", "register", "login", "refresh", "forgot-password", "reset-password",
    "verify", "resend-code", "users", "public-profile", "me", "avatar", "listings", "submit",
    "files", "photos", "edit", "search", "suggest", "catalog", "query", "map", "moderation",
    "cases", "auto-releases", "decision", "documents", "blacklist", "remove", "notifications",
    "ticket", "read", "messages", "conversations", "analytics", "dashboard", "alerts",
    "client-navigation", "history", "investment-score", "rent-estimate", "health", "websocket",
})


def normalize_gateway_path(path: str) -> str:
    """Group gateway URLs by a fixed top-level route family."""
    parts = path.split("/", 2)
    first = parts[1] if len(parts) > 1 else ""
    return f"/{first}" if first in _GATEWAY_SEGMENTS else "/unmatched"


def _escape_label(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


class HttpMetrics:
    """Small dependency-free Prometheus registry with bounded label sets."""

    def __init__(self, service: str) -> None:
        self.service = service
        self._lock = Lock()
        self._requests: dict[tuple[str, str, str], int] = defaultdict(int)
        self._durations: dict[tuple[str, str], list[float]] = defaultdict(lambda: [0.0] * (len(_BUCKETS) + 2))
        self._navigation: dict[str, list[float]] = defaultdict(lambda: [0.0] * (len(_BUCKETS) + 2))

    def observe_request(self, method: str, route: str, status: int, duration: float) -> None:
        method = method if method in {"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"} else "OTHER"
        route = route if route and len(route) <= 160 else "/unmatched"
        with self._lock:
            self._requests[(method, route, str(status))] += 1
            self._observe(self._durations[(method, route)], duration)

    def observe_navigation(self, page: str, duration: float) -> None:
        if page not in _PAGE_NAMES or not 0 <= duration <= 120:
            return
        with self._lock:
            self._observe(self._navigation[page], duration)

    @staticmethod
    def _observe(values: list[float], duration: float) -> None:
        for index, bound in enumerate(_BUCKETS):
            if duration <= bound:
                values[index] += 1
        values[-2] += 1
        values[-1] += duration

    def render(self) -> str:
        with self._lock:
            requests = dict(self._requests)
            durations = {key: value.copy() for key, value in self._durations.items()}
            navigation = {key: value.copy() for key, value in self._navigation.items()}

        lines = [
            "# HELP http_requests_total Completed HTTP requests.",
            "# TYPE http_requests_total counter",
        ]
        for (method, route, status), count in sorted(requests.items()):
            labels = f'service="{_escape_label(self.service)}",method="{method}",route="{_escape_label(route)}",status="{status}"'
            lines.append(f"http_requests_total{{{labels}}} {count}")

        lines.extend([
            "# HELP http_request_duration_seconds HTTP request duration in seconds.",
            "# TYPE http_request_duration_seconds histogram",
        ])
        for (method, route), values in sorted(durations.items()):
            base = f'service="{_escape_label(self.service)}",method="{method}",route="{_escape_label(route)}"'
            for index, bound in enumerate(_BUCKETS):
                lines.append(f'http_request_duration_seconds_bucket{{{base},le="{bound:g}"}} {int(values[index])}')
            lines.extend([
                f'http_request_duration_seconds_bucket{{{base},le="+Inf"}} {int(values[-2])}',
                f"http_request_duration_seconds_sum{{{base}}} {values[-1]:.9g}",
                f"http_request_duration_seconds_count{{{base}}} {int(values[-2])}",
            ])

        lines.extend([
            "# HELP client_navigation_duration_seconds Browser navigation duration in seconds.",
            "# TYPE client_navigation_duration_seconds histogram",
        ])
        for page, values in sorted(navigation.items()):
            base = f'page="{page}"'
            for index, bound in enumerate(_BUCKETS):
                lines.append(f'client_navigation_duration_seconds_bucket{{{base},le="{bound:g}"}} {int(values[index])}')
            lines.extend([
                f'client_navigation_duration_seconds_bucket{{{base},le="+Inf"}} {int(values[-2])}',
                f"client_navigation_duration_seconds_sum{{{base}}} {values[-1]:.9g}",
                f"client_navigation_duration_seconds_count{{{base}}} {int(values[-2])}",
            ])
        return "\n".join(lines) + "\n"


def instrument_app(app: FastAPI, service_name: str) -> None:
    """Attach a Prometheus endpoint and safe HTTP timing middleware to an app."""
    metrics = HttpMetrics(service_name)
    app.state.http_metrics = metrics
    request_logger = logging.getLogger(f"{service_name}.http")
    request_logger.handlers.clear()
    request_handler = logging.StreamHandler(sys.stdout)
    request_handler.setFormatter(logging.Formatter("%(message)s"))
    request_logger.addHandler(request_handler)
    request_logger.setLevel(logging.INFO)
    request_logger.propagate = False

    @app.middleware("http")
    async def observe_http(request: Request, call_next: Any) -> Response:
        started = time.perf_counter()
        status_code = 500
        if request.url.path == "/metrics":
            return await call_next(request)
        try:
            response = await call_next(request)
            status_code = response.status_code
            return response
        finally:
            elapsed = time.perf_counter() - started
            matched_route = request.scope.get("route")
            route = (
                normalize_gateway_path(request.url.path)
                if service_name == "api-gateway"
                else getattr(matched_route, "path", None) or normalize_gateway_path(request.url.path)
            )
            metrics.observe_request(request.method, route, status_code, elapsed)
            request_logger.info(json.dumps({
                "event": "http_request",
                "service": service_name,
                "method": request.method,
                "route": route,
                "status": status_code,
                "duration_ms": round(elapsed * 1000, 2),
            }, separators=(",", ":")))

    @app.get("/metrics", include_in_schema=False)
    async def metrics_endpoint() -> Response:
        return Response(metrics.render(), media_type="text/plain; version=0.0.4; charset=utf-8")


__all__ = ["HttpMetrics", "instrument_app", "normalize_gateway_path"]