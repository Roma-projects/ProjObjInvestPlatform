"""Regression tests: auth-service exposes user counters only to the analytics service."""

import unittest
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import HTTPException
from starlette.requests import Request

from app.routers import internal

SECRET = "x" * 40


def make_request(token: str | None) -> Request:
    headers = [(b"x-analytics-token", token.encode())] if token is not None else []
    return Request({
        "type": "http",
        "method": "GET",
        "path": "/internal/auth/analytics/summary",
        "headers": headers,
        "query_string": b"",
        "client": ("127.0.0.1", 1),
        "server": ("test", 80),
        "scheme": "http",
        "root_path": "",
        "http_version": "1.1",
        "asgi": {"version": "3.0"},
    })


class AnalyticsSummaryAuthTests(unittest.TestCase):
    def test_rejects_missing_token(self) -> None:
        with patch.object(internal.settings, "analytics_auth_secret", SECRET):
            with self.assertRaises(HTTPException) as ctx:
                internal._require_analytics_service(make_request(None))
        self.assertEqual(ctx.exception.status_code, 403)

    def test_rejects_wrong_token(self) -> None:
        with patch.object(internal.settings, "analytics_auth_secret", SECRET):
            with self.assertRaises(HTTPException):
                internal._require_analytics_service(make_request("y" * 40))

    def test_accepts_matching_token(self) -> None:
        with patch.object(internal.settings, "analytics_auth_secret", SECRET):
            internal._require_analytics_service(make_request(SECRET))  # must not raise

    def test_moderation_secret_is_not_accepted_by_analytics_endpoint(self) -> None:
        # Separate secrets: a leaked moderation token must not read analytics.
        with patch.object(internal.settings, "analytics_auth_secret", SECRET), \
                patch.object(internal.settings, "moderation_service_shared_secret", "m" * 40):
            with self.assertRaises(HTTPException):
                internal._require_analytics_service(make_request("m" * 40))


class AnalyticsSummaryPayloadTests(unittest.IsolatedAsyncioTestCase):
    async def test_payload_contains_counters_and_no_personal_fields(self) -> None:
        totals = SimpleNamespace(total=10, active=8, banned=1, email_verified=7,
                                 moderators=2, registered_in_window=3)
        day_rows = [SimpleNamespace(day=datetime(2026, 12, 20, tzinfo=timezone.utc), registered=3)]
        session = MagicMock()
        session.execute = AsyncMock(side_effect=[
            MagicMock(one=MagicMock(return_value=totals)),
            MagicMock(all=MagicMock(return_value=day_rows)),
        ])
        with patch.object(internal.settings, "analytics_auth_secret", SECRET):
            result = await internal.users_analytics_summary(make_request(SECRET), days=30, session=session)

        self.assertEqual(result["total"], 10)
        self.assertEqual(result["active"], 8)
        self.assertEqual(result["banned"], 1)
        self.assertEqual(result["registrations_by_day"][0]["registered"], 3)
        self.assertTrue(result["registrations_by_day"][0]["at"].startswith("2026-12-20"))
        forbidden = {"email", "phone", "first_name", "last_name", "user_id", "password_hash"}
        self.assertFalse(forbidden & set(result))
        self.assertFalse(forbidden & set(result["registrations_by_day"][0]))


if __name__ == "__main__":
    unittest.main()
