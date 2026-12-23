"""Regression tests for ClickHouse snapshot rows and history queries (pure logic, no network).

They pin three things: the row shape matches the table DDL, only counters leave the collector
(no personal data), and history SQL uses bound parameters with whitelisted service names.
"""

import re
import unittest
from datetime import datetime, timedelta, timezone

from app import history, snapshots
from app.metrics import build_service_rows

NOW = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)


def table_columns(table: str) -> set[str]:
    ddl = next(statement for statement in snapshots.DDL_STATEMENTS if f"CREATE TABLE IF NOT EXISTS {table} " in statement)
    body = ddl[ddl.index("(") + 1: ddl.index("\n    )")]
    return {line.strip().split()[0] for line in body.splitlines() if line.strip()}


class SnapshotRowsTests(unittest.TestCase):
    def test_service_rows_match_table_columns(self) -> None:
        rows = snapshots.service_rows(NOW, build_service_rows(
            request_rate={"auth-service": 2.0}, error_rate={"auth-service": 0.5},
            p95_seconds={"auth-service": 0.12}, up={"auth-service": 1.0},
        ))
        self.assertEqual(set(rows[0]), table_columns(snapshots.SERVICE_TABLE))
        auth = next(row for row in rows if row["service"] == "auth-service")
        self.assertEqual(auth["up"], 1)
        self.assertAlmostEqual(auth["error_rate_percent"], 25.0)
        self.assertAlmostEqual(auth["p95_ms"], 120.0)

    def test_missing_p95_is_stored_as_null_not_zero(self) -> None:
        rows = snapshots.service_rows(NOW, build_service_rows({}, {}, {}, {}))
        self.assertTrue(all(row["p95_ms"] is None for row in rows))

    def test_visit_rows_skip_empty_pages_and_match_columns(self) -> None:
        rows = snapshots.visit_rows(NOW, [{"page": "catalog.html", "visits": 7}, {"page": "", "visits": 9}])
        self.assertEqual(len(rows), 1)
        self.assertEqual(set(rows[0]), table_columns(snapshots.PAGE_TABLE))
        self.assertEqual(rows[0]["visits"], 7)

    def test_business_row_uses_real_auth_and_listing_keys(self) -> None:
        row = snapshots.business_row(
            NOW, 30,
            users={"total": 120, "registered_in_window": 9},
            listings={"by_status": {"published": 5, "on_moderation": 2, "rejected": 1},
                      "authors_publishing": 3, "authors_total": 4},
        )
        self.assertEqual(set(row), table_columns(snapshots.BUSINESS_TABLE))
        self.assertEqual(row["users_total"], 120)
        self.assertEqual(row["users_new_in_window"], 9)
        self.assertEqual(row["listings_published"], 5)
        self.assertEqual(row["authors_publishing"], 3)

    def test_business_row_contains_no_personal_fields(self) -> None:
        row = snapshots.business_row(
            NOW, 30,
            users={"total": 1, "email": "x@example.com", "first_name": "Иван", "registered_in_window": 0},
            listings={"by_status": {}, "authors_publishing": 0, "authors_total": 0,
                      "by_business_type": {"food": 1}},
        )
        text = repr(row)
        self.assertNotIn("example.com", text)
        self.assertNotIn("Иван", text)
        self.assertNotIn("food", text)

    def test_negative_and_garbage_numbers_are_clamped_to_zero(self) -> None:
        row = snapshots.business_row(NOW, 30, users={"total": -5, "registered_in_window": "abc"}, listings={})
        self.assertEqual(row["users_total"], 0)
        self.assertEqual(row["users_new_in_window"], 0)

    def test_timestamp_is_utc_clickhouse_format(self) -> None:
        local = datetime(2026, 12, 23, 15, 0, tzinfo=timezone(timedelta(hours=3)))
        self.assertEqual(snapshots._timestamp(local), "2026-12-23 12:00:00")


class HistoryQueryTests(unittest.TestCase):
    def test_service_must_be_whitelisted(self) -> None:
        with self.assertRaises(ValueError):
            history.check_service("auth-service; DROP TABLE x")
        self.assertEqual(history.check_service("auth-service"), "auth-service")

    def test_days_range_is_enforced(self) -> None:
        self.assertEqual(history.check_days(1), 1)
        self.assertEqual(history.check_days(365), 365)
        for bad in (0, 366, -1):
            with self.assertRaises(ValueError):
                history.check_days(bad)

    def test_unknown_service_never_reaches_the_database(self) -> None:
        # Mutation check: the whitelist must be enforced inside service_history itself, not only in
        # check_service. A fake client records any request; none may be sent for an unknown name.
        import asyncio
        from unittest.mock import AsyncMock, MagicMock

        client = MagicMock()
        client.get = AsyncMock()
        client.post = AsyncMock()
        with self.assertRaises(ValueError):
            asyncio.run(history.service_history(client, "auth-service; DROP TABLE x", 7))
        client.get.assert_not_called()
        client.post.assert_not_called()

    def test_sql_uses_only_bound_parameters_for_user_input(self) -> None:
        for sql in (history.service_history_sql(), history.business_history_sql(), history.visits_history_sql()):
            self.assertIn("{days:UInt16}", sql)
            self.assertNotIn("'", sql, "string literals must not be built into SQL")
        self.assertIn("{service:String}", history.service_history_sql())
        self.assertIsNone(re.search(r"\{(?!days:UInt16\}|service:String\})[a-z_]+\}", history.service_history_sql()))


if __name__ == "__main__":
    unittest.main()
