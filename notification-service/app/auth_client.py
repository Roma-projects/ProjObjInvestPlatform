"""HTTP-клиент к auth-service для получения почты и списка модераторов.

Обращения кешируются на короткое время, чтобы не дёргать auth-service на каждое событие,
и завершаются по таймауту, чтобы падение auth-service не блокировало доставку in-app уведомлений.
"""

from __future__ import annotations

import logging
import time
from typing import Any

import httpx

from app.config import get_settings

logger = logging.getLogger(__name__)
settings = get_settings()

AUTH_TIMEOUT_SECONDS = 5.0
CACHE_TTL_SECONDS = 300.0


class AuthClientError(Exception):
    """Ошибка обращения к auth-service с кодом и местом сбоя."""

    def __init__(self, code: str, location: str, detail: str) -> None:
        super().__init__(detail)
        self.code = code
        self.location = location
        self.detail = detail


class AuthClient:
    def __init__(self) -> None:
        self._client: httpx.AsyncClient | None = None
        self._target_cache: dict[str, tuple[float, dict[str, Any] | None]] = {}
        self._moderators_cache: tuple[list[str], float] = ([], 0.0)

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(
                base_url=settings.auth_service_url.rstrip("/"),
                timeout=AUTH_TIMEOUT_SECONDS,
            )
        return self._client

    def _headers(self) -> dict[str, str]:
        return {"X-Notification-Token": settings.notification_service_shared_secret}

    async def notification_target(self, user_id: str) -> dict[str, Any] | None:
        """Почта и настройки уведомлений пользователя, или None, если пользователь не найден."""
        cached = self._target_cache.get(user_id)
        if cached is not None and cached[0] > time.monotonic():
            return cached[1]
        try:
            response = await self._http().get(
                f"/internal/auth/users/{user_id}/notification-target", headers=self._headers()
            )
        except httpx.HTTPError as exc:
            raise AuthClientError("AUTH_RESOLVE_FAILED", "notification-service.auth_client", str(exc)) from exc
        if response.status_code == 404:
            self._target_cache[user_id] = (time.monotonic() + CACHE_TTL_SECONDS, None)
            return None
        if response.status_code != 200:
            raise AuthClientError(
                "AUTH_RESOLVE_FAILED", "notification-service.auth_client", f"status={response.status_code}"
            )
        data = response.json()
        self._target_cache[user_id] = (time.monotonic() + CACHE_TTL_SECONDS, data)
        return data

    async def moderators(self) -> list[str]:
        """Список стабильных UUID активных модераторов."""
        cached_ids, cached_at = self._moderators_cache
        if cached_ids and cached_at > time.monotonic():
            return cached_ids
        try:
            response = await self._http().get("/internal/auth/moderators", headers=self._headers())
        except httpx.HTTPError as exc:
            raise AuthClientError("AUTH_RESOLVE_FAILED", "notification-service.auth_client", str(exc)) from exc
        if response.status_code != 200:
            raise AuthClientError(
                "AUTH_RESOLVE_FAILED", "notification-service.auth_client", f"status={response.status_code}"
            )
        user_ids = list(response.json().get("user_ids", []))
        self._moderators_cache = (user_ids, time.monotonic() + CACHE_TTL_SECONDS)
        return user_ids
