"""Regression tests for Gateway role enforcement and trusted identity headers."""

import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from starlette.requests import Request

os.environ.setdefault("JWT_PUBLIC_KEY_B64", "A" * 256)
os.environ.setdefault("REDIS_URL", "redis://localhost:6379/0")
os.environ.setdefault("RABBITMQ_URL", "amqp://test:test@localhost/")
for _secret in (
    "AUTH_GATEWAY_SECRET",
    "LISTING_GATEWAY_SECRET",
    "SEARCH_GATEWAY_SECRET",
    "NOTIFICATION_GATEWAY_SECRET",
    "MESSAGING_GATEWAY_SECRET",
    "MODERATION_GATEWAY_SECRET",
    "ANALYTICS_GATEWAY_SECRET",
):
    os.environ.setdefault(_secret, f"test-{_secret.lower()}-long-enough")

from app.main import route_request


def make_request(path: str, method: str = "GET", headers: dict[str, str] | None = None) -> Request:
    raw_headers = [(key.lower().encode(), value.encode()) for key, value in (headers or {}).items()]
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": raw_headers,
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }
    request = Request(scope)
    request.scope["app"] = SimpleNamespace(state=SimpleNamespace(
        redis=SimpleNamespace(eval=AsyncMock(return_value=1)),
        http=SimpleNamespace(request=AsyncMock(return_value=SimpleNamespace(
            content=b"{}", status_code=200, headers={"content-type": "application/json"}
        ))),
    ))
    request._body = b""

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    request._receive = receive
    return request


def configure_gateway_settings(settings) -> None:
    settings.rate_limit_per_minute = 120
    settings.auth_rate_limit_per_minute = 15
    settings.upload_rate_limit_per_minute = 10


class GatewayAuthorizationRoutingTests(unittest.IsolatedAsyncioTestCase):
    async def test_seller_is_denied_moderation_routes(self) -> None:
        request = make_request("/moderation/cases", headers={"authorization": "Bearer test"})

        with (
            patch("app.main._verify_token", new=AsyncMock(return_value={"role": "user", "sub": "seller-id"})),
            patch("app.main.settings") as settings,
        ):
            configure_gateway_settings(settings)
            with self.assertRaises(HTTPException) as raised:
                await route_request("moderation/cases", request)

        self.assertEqual(raised.exception.status_code, 403)

    async def test_moderator_is_denied_seller_listing_management(self) -> None:
        request = make_request("/listings", headers={"authorization": "Bearer test"})

        with (
            patch("app.main._verify_token", new=AsyncMock(return_value={"role": "moderator", "sub": "moderator-id"})),
            patch("app.main.settings") as settings,
        ):
            configure_gateway_settings(settings)
            with self.assertRaises(HTTPException) as raised:
                await route_request("listings", request)

        self.assertEqual(raised.exception.status_code, 403)

    async def test_gateway_discards_client_identity_headers_and_sets_verified_claims(self) -> None:
        request = make_request("/analytics/dashboard", headers={
            "authorization": "Bearer test",
            "x-authenticated-user-id": "attacker-id",
            "x-authenticated-user-role": "moderator",
            "x-gateway-token": "attacker-token",
        })

        with (
            patch("app.main._verify_token", new=AsyncMock(return_value={
                "role": "moderator", "user_id": "verified-id", "sub": "legacy-id",
            })),
            patch("app.main.settings") as settings,
        ):
            configure_gateway_settings(settings)
            settings.analytics_url = "http://analytics-service:8000"
            settings.analytics_gateway_secret = "trusted-gateway-secret"
            response = await route_request("analytics/dashboard", request)

        self.assertEqual(response.status_code, 200)
        forwarded = request.app.state.http.request.call_args.kwargs["headers"]
        self.assertEqual(forwarded["x-authenticated-user-id"], "verified-id")
        self.assertEqual(forwarded["x-authenticated-user-role"], "moderator")
        self.assertEqual(forwarded["x-gateway-token"], "trusted-gateway-secret")

    async def test_public_analytics_ingest_does_not_forward_spoofed_identity(self) -> None:
        request = make_request("/analytics/client-navigation", "POST", headers={
            "x-authenticated-user-id": "attacker-id",
            "x-authenticated-user-role": "moderator",
            "x-gateway-token": "attacker-token",
        })

        with patch("app.main.settings") as settings:
            configure_gateway_settings(settings)
            settings.analytics_url = "http://analytics-service:8000"
            settings.analytics_gateway_secret = "trusted-gateway-secret"
            response = await route_request("analytics/client-navigation", request)

        self.assertEqual(response.status_code, 200)
        forwarded = request.app.state.http.request.call_args.kwargs["headers"]
        self.assertNotIn("x-authenticated-user-id", forwarded)
        self.assertNotIn("x-authenticated-user-role", forwarded)
        self.assertEqual(forwarded["x-gateway-token"], "trusted-gateway-secret")


if __name__ == "__main__":
    unittest.main()