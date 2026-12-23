"""Outbound calls to other services' internal analytics endpoints, with a short TTL cache.

Each source has its own secret (least privilege): a leaked analytics token cannot call
other internal APIs, and the owning service only accepts its own secret.
"""

from __future__ import annotations

import asyncio
import os
import time
from typing import Any

import httpx

AUTH_SERVICE_URL = os.environ.get("AUTH_SERVICE_URL", "http://auth-service:8000").rstrip("/")
LISTING_SERVICE_URL = os.environ.get("LISTING_SERVICE_URL", "http://listing-service:8000").rstrip("/")
AUTH_ANALYTICS_SECRET = os.environ.get("ANALYTICS_AUTH_SECRET", "")
LISTING_ANALYTICS_SECRET = os.environ.get("ANALYTICS_LISTING_SECRET", "")

CACHE_TTL_SECONDS = 20.0
_cache: dict[str, tuple[float, Any]] = {}
_locks: dict[str, asyncio.Lock] = {}


class SourceUnavailable(Exception):
    """Raised when an upstream analytics source cannot be read; the caller shows a block error."""


def _lock_for(key: str) -> asyncio.Lock:
    lock = _locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _locks[key] = lock
    return lock


async def _cached(key: str, loader) -> Any:
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < CACHE_TTL_SECONDS:
        return hit[1]
    async with _lock_for(key):
        hit = _cache.get(key)
        if hit and time.monotonic() - hit[0] < CACHE_TTL_SECONDS:
            return hit[1]
        value = await loader()
        _cache[key] = (time.monotonic(), value)
        return value


async def _get_json(client: httpx.AsyncClient, url: str, headers: dict[str, str], params: dict[str, Any]) -> Any:
    try:
        response = await client.get(url, headers=headers, params=params)
        response.raise_for_status()
        return response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise SourceUnavailable(url) from exc


async def fetch_users_summary(client: httpx.AsyncClient, days: int) -> dict[str, Any]:
    if not AUTH_ANALYTICS_SECRET:
        raise SourceUnavailable("auth secret is not configured")

    async def load() -> dict[str, Any]:
        return await _get_json(
            client, f"{AUTH_SERVICE_URL}/internal/auth/analytics/summary",
            {"X-Analytics-Token": AUTH_ANALYTICS_SECRET}, {"days": days},
        )

    return await _cached(f"users:{days}", load)


async def fetch_listings_summary(client: httpx.AsyncClient, days: int) -> dict[str, Any]:
    if not LISTING_ANALYTICS_SECRET:
        raise SourceUnavailable("listing secret is not configured")

    async def load() -> dict[str, Any]:
        return await _get_json(
            client, f"{LISTING_SERVICE_URL}/internal/listings/analytics/summary",
            {"X-Analytics-Token": LISTING_ANALYTICS_SECRET}, {"days": days},
        )

    return await _cached(f"listings:{days}", load)


def clear_cache() -> None:
    """Drop cached upstream results (used by tests)."""
    _cache.clear()
