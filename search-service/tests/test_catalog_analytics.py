"""Regression tests for catalog analytics aggregation (pure logic, no MongoDB)."""

import unittest
from datetime import datetime, timedelta, timezone

from app.services.catalog_analytics import CatalogRow, summarize_catalog

NOW = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)


def row(business_type: str | None, hours_ago: float | None, verification: str | None = "basic") -> CatalogRow:
    published = NOW - timedelta(hours=hours_ago) if hours_ago is not None else None
    return CatalogRow(business_type=business_type, verification_status=verification, published_at=published)


class CatalogAnalyticsTests(unittest.TestCase):
    def test_counts_only_listings_published_inside_the_window(self) -> None:
        # Only the 1-hour-old listing is inside the 24-hour window; 25 h and 30 h ago are outside.
        rows = [row("cafe", 1), row("cafe", 30), row("shop", 25)]
        result = summarize_catalog(rows, "24h", now=NOW)
        self.assertEqual(result["published_in_range"], 1)
        self.assertEqual(result["business_types"], {"cafe": 1})

    def test_undated_legacy_listings_are_reported_not_guessed(self) -> None:
        rows = [row("cafe", None), row("cafe", None), row("shop", 1)]
        result = summarize_catalog(rows, "7d", now=NOW)
        self.assertEqual(result["undated_listings"], 2)
        self.assertEqual(result["published_in_range"], 1)

    def test_missing_type_and_verification_are_labelled_unknown(self) -> None:
        rows = [row(None, 1, verification=None)]
        result = summarize_catalog(rows, "24h", now=NOW)
        self.assertEqual(result["business_types"], {"unknown": 1})
        self.assertEqual(result["verification_levels"], {"unknown": 1})

    def test_verification_levels_are_counted(self) -> None:
        rows = [row("cafe", 1, "deep"), row("cafe", 2, "basic")]
        self.assertEqual(summarize_catalog(rows, "24h", now=NOW)["verification_levels"], {"deep": 1, "basic": 1})

    def test_series_buckets_cover_the_range(self) -> None:
        result = summarize_catalog([row("cafe", 1.5)], "24h", now=NOW)
        self.assertEqual(result["bucket_hours"], 1)
        self.assertEqual(sum(bucket["published"] for bucket in result["series"]), 1)
        self.assertGreaterEqual(len(result["series"]), 24)

    def test_unsupported_range_is_rejected(self) -> None:
        with self.assertRaises(ValueError):
            summarize_catalog([], "1y", now=NOW)

    def test_output_contains_no_listing_content(self) -> None:
        result = summarize_catalog([row("cafe", 1)], "24h", now=NOW)
        forbidden = {"sale_price", "business_name", "seller_id", "photos", "location"}
        self.assertFalse(forbidden & set(result.keys()))


if __name__ == "__main__":
    unittest.main()
