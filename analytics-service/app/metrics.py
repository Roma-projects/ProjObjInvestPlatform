"""Pure helpers that turn Prometheus API responses into dashboard-ready structures.

No network calls here: the router fetches JSON, these functions only reshape it.
Every service name is taken from the scrape targets list, so unknown labels are ignored.
"""

from __future__ import annotations

from typing import Any

# Services that appear on the dashboard (must match monitoring/prometheus.yml job names).
MONITORED_SERVICES: tuple[str, ...] = (
    "api-gateway",
    "auth-service",
    "listing-service",
    "moderation-service",
    "search-service",
    "messaging-service",
    "notification-service",
    "analytics-service",
    "analytic-ai",
    "analytic-scripts",
    "parsers",
)


def _vector_value(result: dict[str, Any]) -> float | None:
    try:
        return float(result["value"][1])
    except (KeyError, IndexError, TypeError, ValueError):
        return None


def per_service_instant(vector_payload: list[dict[str, Any]], label: str = "job") -> dict[str, float]:
    """Map instant-vector results to {service: value}, keeping only known services."""
    values: dict[str, float] = {}
    for item in vector_payload:
        name = (item.get("metric") or {}).get(label)
        value = _vector_value(item)
        if name in MONITORED_SERVICES and value is not None:
            values[name] = value
    return values


def matrix_series(matrix_payload: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Convert a range-query matrix into [{at, value}] points for one series (first result)."""
    if not matrix_payload:
        return []
    points: list[dict[str, Any]] = []
    for ts, raw in matrix_payload[0].get("values", []):
        try:
            value = float(raw)
        except (TypeError, ValueError):
            continue
        points.append({"at": int(float(ts)), "value": round(value, 4)})
    return points


def build_service_rows(
    request_rate: dict[str, float],
    error_rate: dict[str, float],
    p95_seconds: dict[str, float],
    up: dict[str, float],
) -> list[dict[str, Any]]:
    """One row per monitored service, in a stable order, with safe defaults."""
    rows: list[dict[str, Any]] = []
    for name in MONITORED_SERVICES:
        rps = request_rate.get(name, 0.0)
        errors = error_rate.get(name, 0.0)
        ratio = round(errors / rps * 100, 2) if rps > 0 else 0.0
        rows.append({
            "service": name,
            "up": up.get(name, 0.0) >= 1,
            "requests_per_second": round(rps, 3),
            "error_rate_percent": ratio,
            "p95_ms": round(p95_seconds[name] * 1000, 1) if name in p95_seconds else None,
        })
    return rows


def page_visits(visit_payload: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Client navigation counts per page, sorted by visits (most frequent first)."""
    rows = []
    for item in visit_payload:
        page = (item.get("metric") or {}).get("page")
        value = _vector_value(item)
        if page and value is not None:
            rows.append({"page": page, "visits": int(round(value))})
    return sorted(rows, key=lambda row: row["visits"], reverse=True)
