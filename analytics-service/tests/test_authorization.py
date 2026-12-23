"""Regression tests for internal gateway and moderator authorization."""

import unittest
from unittest.mock import patch

import httpx
from fastapi import HTTPException
from starlette.requests import Request

from app.main import app, require_gateway, require_moderator


def make_request(headers: dict[str, str] | None = None) -> Request:
    return Request({
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": "/api/v1/analytics/dashboard",
        "raw_path": b"/api/v1/analytics/dashboard",
        "query_string": b"",
        "root_path": "",
        "headers": [(key.lower().encode(), value.encode()) for key, value in (headers or {}).items()],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    })


class AnalyticsAuthorizationTests(unittest.IsolatedAsyncioTestCase):
    async def test_client_navigation_endpoint_accepts_gateway_token_without_user_role(self) -> None:
        transport = httpx.ASGITransport(app=app)
        with patch("app.main.GATEWAY_SECRET", "trusted-gateway-token"):
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                response = await client.post(
                    "/api/v1/analytics/client-navigation",
                    headers={"x-gateway-token": "trusted-gateway-token"},
                    json={"page": "moderator-favorites.html", "duration_ms": 125},
                )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "accepted"})

    async def test_dashboard_endpoint_rejects_request_without_gateway_token(self) -> None:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            response = await client.get("/api/v1/analytics/dashboard")

        self.assertEqual(response.status_code, 403)

    async def test_dashboard_endpoint_rejects_gateway_request_without_moderator_role(self) -> None:
        transport = httpx.ASGITransport(app=app)
        with patch("app.main.GATEWAY_SECRET", "trusted-gateway-token"):
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                response = await client.get("/api/v1/analytics/dashboard", headers={
                    "x-gateway-token": "trusted-gateway-token",
                    "x-authenticated-user-role": "user",
                })

        self.assertEqual(response.status_code, 403)

    async def test_client_navigation_can_be_recorded_with_gateway_token_and_no_user_role(self) -> None:
        request = make_request({"x-gateway-token": "trusted-gateway-token"})

        with patch("app.main.GATEWAY_SECRET", "trusted-gateway-token"):
            await require_gateway(request)

        with self.assertRaises(HTTPException) as raised:
            await require_moderator(request)
        self.assertEqual(raised.exception.status_code, 403)

    async def test_dashboard_requires_gateway_and_moderator_role(self) -> None:
        request = make_request({
            "x-gateway-token": "trusted-gateway-token",
            "x-authenticated-user-role": "moderator",
        })

        with patch("app.main.GATEWAY_SECRET", "trusted-gateway-token"):
            await require_gateway(request)
        await require_moderator(request)

    async def test_client_cannot_satisfy_gateway_authentication_with_spoofed_role_only(self) -> None:
        request = make_request({"x-authenticated-user-role": "moderator"})

        with patch("app.main.GATEWAY_SECRET", "trusted-gateway-token"):
            with self.assertRaises(HTTPException) as raised:
                await require_gateway(request)

        self.assertEqual(raised.exception.status_code, 403)

    async def test_gateway_authentication_fails_closed_when_secret_is_unconfigured(self) -> None:
        request = make_request({"x-gateway-token": "any-token"})

        with patch("app.main.GATEWAY_SECRET", ""):
            with self.assertRaises(HTTPException) as raised:
                await require_gateway(request)

        self.assertEqual(raised.exception.status_code, 403)


if __name__ == "__main__":
    unittest.main()