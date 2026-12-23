"""Regression tests: Prometheus reshaping, per-service rows, page visits and upstream clients."""

import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import httpx

from app import clients
from app.metrics import MONITORED_SERVICES, build_service_rows, matrix_series, page_visits, per_service_instant


def vec(name_label: str, value: str, label: str = "job") -> dict:
    return {"metric": {label: name_label}, "value": [1700000000, value]}


class MetricsShapingTests(unittest.TestCase):
    def test_per_service_keeps_only_known_jobs(self) -> None:
        payload = [vec("auth-service", "2.5"), vec("unknown-thing", "9"), vec("parsers", "1")]
        self.assertEqual(per_service_instant(payload), {"auth-service": 2.5, "parsers": 1.0})

    def test_per_service_skips_broken_values(self) -> None:
        payload = [{"metric": {"job": "auth-service"}, "value": [1, "NaN-ish"]}, {"metric": {}, "value": [1, "3"]}]
        self.assertEqual(per_service_instant(payload), {})

    def test_service_rows_are_stable_and_safe_without_data(self) -> None:
        rows = build_service_rows({}, {}, {}, {})
        self.assertEqual([row["service"] for row in rows], list(MONITORED_SERVICES))
        self.assertTrue(all(row["requests_per_second"] == 0.0 for row in rows))
        self.assertTrue(all(row["error_rate_percent"] == 0.0 for row in rows))
        self.assertTrue(all(row["p95_ms"] is None for row in rows))
        self.assertTrue(all(row["up"] is False for row in rows))

    def test_error_share_and_p95_conversion(self) -> None:
        rows = build_service_rows(
            request_rate={"listing-service": 10.0},
            error_rate={"listing-service": 1.0},
            p95_seconds={"listing-service": 0.25},
            up={"listing-service": 1.0},
        )
        row = next(item for item in rows if item["service"] == "listing-service")
        self.assertEqual(row["error_rate_percent"], 10.0)
        self.assertEqual(row["p95_ms"], 250.0)
        self.assertTrue(row["up"])

    def test_matrix_series_converts_points(self) -> None:
        payload = [{"values": [[1700000000, "1.5"], [1700000060, "bad"], [1700000120, "2"]]}]
        self.assertEqual(matrix_series(payload), [
            {"at": 1700000000, "value": 1.5},
            {"at": 1700000120, "value": 2.0},
        ])
        self.assertEqual(matrix_series([]), [])

    def test_page_visits_sorted_most_frequent_first(self) -> None:
        payload = [
            {"metric": {"page": "catalog.html"}, "value": [1, "12"]},
            {"metric": {"page": "analytics.html"}, "value": [1, "40"]},
            {"metric": {}, "value": [1, "99"]},
        ]
        self.assertEqual(page_visits(payload), [
            {"page": "analytics.html", "visits": 40},
            {"page": "catalog.html", "visits": 12},
        ])


class UpstreamClientTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        clients.clear_cache()

    async def test_missing_secret_fails_closed_without_network_call(self) -> None:
        client = MagicMock()
        client.get = AsyncMock()
        with patch.object(clients, "AUTH_ANALYTICS_SECRET", ""):
            with self.assertRaises(clients.SourceUnavailable):
                await clients.fetch_users_summary(client, 30)
        client.get.assert_not_called()

    async def test_sends_only_its_own_secret_header(self) -> None:
        response = MagicMock()
        response.raise_for_status = MagicMock()
        response.json = MagicMock(return_value={"total": 3})
        client = MagicMock()
        client.get = AsyncMock(return_value=response)
        with patch.object(clients, "AUTH_ANALYTICS_SECRET", "s" * 40):
            result = await clients.fetch_users_summary(client, 30)
        self.assertEqual(result, {"total": 3})
        _, kwargs = client.get.call_args
        self.assertEqual(kwargs["headers"], {"X-Analytics-Token": "s" * 40})
        self.assertNotIn("Authorization", kwargs["headers"])

    async def test_cache_prevents_second_upstream_call(self) -> None:
        response = MagicMock()
        response.raise_for_status = MagicMock()
        response.json = MagicMock(return_value={"authors_publishing": 1})
        client = MagicMock()
        client.get = AsyncMock(return_value=response)
        with patch.object(clients, "LISTING_ANALYTICS_SECRET", "l" * 40):
            await clients.fetch_listings_summary(client, 7)
            await clients.fetch_listings_summary(client, 7)
        self.assertEqual(client.get.await_count, 1)

    async def test_http_error_becomes_source_unavailable(self) -> None:
        client = MagicMock()
        client.get = AsyncMock(side_effect=httpx.ConnectError("down"))
        with patch.object(clients, "LISTING_ANALYTICS_SECRET", "l" * 40):
            with self.assertRaises(clients.SourceUnavailable):
                await clients.fetch_listings_summary(client, 30)


if __name__ == "__main__":
    unittest.main()
