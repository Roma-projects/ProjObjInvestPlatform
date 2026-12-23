"""Regression tests for the moderator analytics aggregation (pure logic, no database)."""

import unittest
from datetime import datetime, timedelta, timezone

from app.services.analytics import CaseRow, summarize

NOW = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)


def case(status: str, created_hours_ago: float, decided_hours_ago: float | None = None,
         level: str = "basic", decision: str | None = None) -> CaseRow:
    created = NOW - timedelta(hours=created_hours_ago)
    decided = NOW - timedelta(hours=decided_hours_ago) if decided_hours_ago is not None else None
    return CaseRow(status=status, verification_level=level, created_at=created, decided_at=decided, decision=decision)


class ModerationAnalyticsTests(unittest.TestCase):
    def test_empty_input_returns_zeros_and_null_rates(self) -> None:
        result = summarize([], "24h", now=NOW)
        self.assertEqual(result["queue_now"], 0)
        self.assertEqual(result["incoming"], 0)
        self.assertEqual(result["decided"], 0)
        self.assertIsNone(result["approval_rate"])
        self.assertIsNone(result["rejection_rate"])
        self.assertIsNone(result["decision_time_minutes"]["median"])

    def test_rates_and_breakdown_are_computed_from_decisions(self) -> None:
        rows = [
            case("approved", 2, 1),
            case("auto_approved", 3, 2),
            case("rejected", 4, 3),
            case("removed", 5, 4),
        ]
        result = summarize(rows, "24h", now=NOW)
        self.assertEqual(result["decided"], 4)
        self.assertEqual(result["approval_rate"], 50.0)
        self.assertEqual(result["rejection_rate"], 50.0)
        self.assertEqual(result["decision_breakdown"]["approved"], 1)
        self.assertEqual(result["decision_breakdown"]["rejected"], 1)

    def test_queue_counts_only_pending_cases(self) -> None:
        rows = [case("pending", 1), case("pending", 2), case("approved", 3, 2)]
        self.assertEqual(summarize(rows, "24h", now=NOW)["queue_now"], 2)

    def test_case_created_before_window_but_decided_inside_counts_as_decision(self) -> None:
        rows = [case("approved", 100, 5)]  # created 100 h ago (outside 24h), decided 5 h ago
        result = summarize(rows, "24h", now=NOW)
        self.assertEqual(result["decided"], 1)
        self.assertEqual(result["incoming"], 0)

    def test_decision_time_median_and_p95_in_minutes(self) -> None:
        rows = [
            case("approved", 1.0, 0.5),   # 30 min
            case("approved", 2.0, 1.0),   # 60 min
            case("rejected", 3.0, 2.0),   # 60 min
            case("approved", 4.0, 2.5),   # 90 min
        ]
        result = summarize(rows, "24h", now=NOW)
        self.assertEqual(result["decision_time_minutes"]["median"], 60.0)
        self.assertGreaterEqual(result["decision_time_minutes"]["p95"], 60.0)

    def test_series_has_one_bucket_per_hour_for_24h(self) -> None:
        result = summarize([], "24h", now=NOW)
        self.assertEqual(result["bucket_hours"], 1)
        self.assertGreaterEqual(len(result["series"]), 24)

    def test_series_has_daily_buckets_for_30d(self) -> None:
        result = summarize([], "30d", now=NOW)
        self.assertEqual(result["bucket_hours"], 24)
        self.assertGreaterEqual(len(result["series"]), 30)

    def test_incoming_is_bucketed_into_its_hour(self) -> None:
        rows = [case("pending", 1.2), case("pending", 1.3)]
        series = summarize(rows, "24h", now=NOW)["series"]
        self.assertEqual(sum(bucket["incoming"] for bucket in series), 2)

    def test_verification_levels_are_counted(self) -> None:
        rows = [case("approved", 1, 0.5, level="deep"), case("approved", 2, 1, level="basic")]
        levels = summarize(rows, "24h", now=NOW)["verification_levels"]
        self.assertEqual(levels, {"deep": 1, "basic": 1})

    def test_unsupported_range_is_rejected(self) -> None:
        with self.assertRaises(ValueError):
            summarize([], "90d", now=NOW)


if __name__ == "__main__":
    unittest.main()
