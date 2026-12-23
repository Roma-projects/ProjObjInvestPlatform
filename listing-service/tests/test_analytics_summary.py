"""Regression tests: listing counters are reachable only with the analytics secret and expose no owner IDs."""

import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

from fastapi import HTTPException
from starlette.requests import Request

from app import dependencies
from app.routers import business_listings as router_module

SECRET = "a" * 40


def make_request(token: str | None) -> Request:
    headers = [(b"x-analytics-token", token.encode())] if token is not None else []
    return Request({
        "type": "http",
        "method": "GET",
        "path": "/internal/listings/analytics/summary",
        "headers": headers,
        "query_string": b"",
        "client": ("127.0.0.1", 1),
        "server": ("test", 80),
        "scheme": "http",
        "root_path": "",
        "http_version": "1.1",
        "asgi": {"version": "3.0"},
    })


class ListingAnalyticsAuthTests(unittest.IsolatedAsyncioTestCase):
    async def test_rejects_missing_and_wrong_token(self) -> None:
        with patch.object(dependencies.settings, "analytics_listing_secret", SECRET):
            with self.assertRaises(HTTPException) as missing:
                await dependencies.require_analytics_service(make_request(None))
            with self.assertRaises(HTTPException) as wrong:
                await dependencies.require_analytics_service(make_request("b" * 40))
        self.assertEqual(missing.exception.status_code, 403)
        self.assertEqual(wrong.exception.status_code, 403)

    async def test_accepts_matching_token(self) -> None:
        with patch.object(dependencies.settings, "analytics_listing_secret", SECRET):
            await dependencies.require_analytics_service(make_request(SECRET))

    async def test_moderation_secret_is_rejected(self) -> None:
        with patch.object(dependencies.settings, "analytics_listing_secret", SECRET), \
                patch.object(dependencies.settings, "moderation_service_shared_secret", "m" * 40):
            with self.assertRaises(HTTPException):
                await dependencies.require_analytics_service(make_request("m" * 40))


class ListingAnalyticsPayloadTests(unittest.IsolatedAsyncioTestCase):
    async def test_payload_counts_owners_without_returning_ids(self) -> None:
        owner = uuid4()
        session = MagicMock()
        session.execute = AsyncMock(side_effect=[
            MagicMock(all=MagicMock(return_value=[("published", 5), ("draft", 2)])),
            MagicMock(one=MagicMock(return_value=(3, 4))),
            MagicMock(all=MagicMock(return_value=[("cafe", 4), ("unknown", 1)])),
            MagicMock(all=MagicMock(return_value=[
                SimpleNamespace(day=datetime(2026, 12, 21, tzinfo=timezone.utc), created=2),
            ])),
        ])
        result = await router_module.listings_analytics_summary(days=30, session=session)

        self.assertEqual(result["by_status"], {"published": 5, "draft": 2})
        self.assertEqual(result["authors_publishing"], 3)
        self.assertEqual(result["authors_total"], 4)
        self.assertEqual(result["by_business_type"], {"cafe": 4, "unknown": 1})
        self.assertEqual(result["created_by_day"][0]["created"], 2)
        self.assertNotIn(str(owner), repr(result))
        for forbidden in ("user_id", "email", "phone", "business_name"):
            self.assertNotIn(forbidden, repr(result))


if __name__ == "__main__":
    unittest.main()
