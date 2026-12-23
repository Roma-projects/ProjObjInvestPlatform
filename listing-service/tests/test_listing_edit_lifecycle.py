"""Regression tests for owner edits, withdrawals, and stale review results."""

import unittest
from datetime import datetime, timezone
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from fastapi import HTTPException

from app.database import Base  # noqa: F401
from app.models.business_listing import BusinessListing
from app.models.outbox import OutboxEvent
from app.rabbitmq.moderation_consumer import ModerationEventsConsumer
from app.rabbitmq.results_consumer import AnalysisResultsConsumer
from app.schemas.business_listing import BusinessListingDraft
from app.services.business_listing_service import BusinessListingService


def make_listing(*, status: str, review_correlation_id: str | None = None) -> BusinessListing:
    listing = BusinessListing(
        id=uuid4(),
        user_id=uuid4(),
        status=status,
        verification_status="basic",
        created_at=datetime.now(timezone.utc),
        updated_at=datetime.now(timezone.utc),
        files={},
        documents={},
        analytics_results=(
            {"review_correlation_id": review_correlation_id}
            if review_correlation_id
            else {}
        ),
    )
    return listing


class ListingEditLifecycleTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.session = Mock()
        self.session.add = Mock()
        self.session.flush = AsyncMock()
        self.session.refresh = AsyncMock()

    async def test_owner_lookup_scopes_listing_by_user(self) -> None:
        service = BusinessListingService(self.session)
        self.session.scalar = AsyncMock(return_value=None)
        user_id, listing_id = uuid4(), uuid4()

        with self.assertRaises(HTTPException) as raised:
            await service.get(user_id, listing_id)

        self.assertEqual(raised.exception.status_code, 404)
        statement = self.session.scalar.await_args.args[0]
        self.assertIn("listings.user_id", str(statement))
        self.assertIn("listings.id", str(statement))

    async def test_editing_published_listing_unpublishes_and_starts_review(self) -> None:
        listing = make_listing(status="published")
        service = BusinessListingService(self.session)
        service.get = AsyncMock(return_value=listing)
        self.session.refresh = AsyncMock(side_effect=lambda row, **kwargs: None)

        result = await service.begin_edit(listing.user_id, listing.id)

        self.assertEqual(result.status, "draft")
        self.assertTrue(listing.analytics_results["requires_re_review"])
        self.assertTrue(listing.analytics_results["review_correlation_id"])
        event = self.session.add.call_args.args[0]
        self.assertIsInstance(event, OutboxEvent)
        self.assertEqual(event.routing_key, "listing.removed")
        self.session.flush.assert_awaited_once()

    async def test_withdrawing_published_listing_retains_record_and_emits_removal(self) -> None:
        listing = make_listing(status="published")
        service = BusinessListingService(self.session)
        service.get = AsyncMock(return_value=listing)
        self.session.delete = AsyncMock()

        await service.delete_draft(listing.user_id, listing.id)

        self.assertEqual(listing.status, "withdrawn")
        self.session.delete.assert_not_awaited()
        self.assertEqual(self.session.add.call_args.args[0].routing_key, "listing.removed")

    async def test_restoring_archived_listing_returns_to_draft(self) -> None:
        listing = make_listing(status="rejected", review_correlation_id="old-review")
        service = BusinessListingService(self.session)
        service.get = AsyncMock(return_value=listing)
        self.session.get = AsyncMock(return_value=None)  # account is not blocked
        self.session.refresh = AsyncMock(side_effect=lambda row, **kwargs: None)

        result = await service.restore(listing.user_id, listing.id)

        self.assertEqual(result.status, "draft")
        self.assertTrue(listing.analytics_results["requires_re_review"])
        self.assertTrue(listing.analytics_results["review_correlation_id"])
        self.assertNotEqual(listing.analytics_results["review_correlation_id"], "old-review")
        self.assertEqual(self.session.add.call_count, 0)  # no removal event on restore
        self.session.flush.assert_awaited_once()

    async def test_restoring_active_listing_is_rejected(self) -> None:
        listing = make_listing(status="published")
        service = BusinessListingService(self.session)
        service.get = AsyncMock(return_value=listing)
        self.session.get = AsyncMock(return_value=None)

        with self.assertRaises(HTTPException) as raised:
            await service.restore(listing.user_id, listing.id)

        self.assertEqual(raised.exception.status_code, 409)

    async def test_restore_is_denied_for_blocked_account(self) -> None:
        from app.models.business_listing import BlockedUser
        listing = make_listing(status="blocked")
        service = BusinessListingService(self.session)
        service.get = AsyncMock(return_value=listing)
        self.session.get = AsyncMock(return_value=BlockedUser(user_id=listing.user_id, reason=""))

        with self.assertRaises(HTTPException) as raised:
            await service.restore(listing.user_id, listing.id)

        self.assertEqual(raised.exception.status_code, 403)

    async def test_stale_analysis_result_does_not_overwrite_current_review(self) -> None:
        listing = make_listing(status="processing", review_correlation_id="current-review")
        session = Mock()
        session.scalar = AsyncMock(return_value=listing)
        session.commit = AsyncMock()
        session_context = AsyncMock()
        session_context.__aenter__.return_value = session

        with patch("app.rabbitmq.results_consumer.AsyncSessionLocal", return_value=session_context):
            await AnalysisResultsConsumer()._save({
                "event": "listing.ai.analysis.completed",
                "listing_id": str(listing.id),
                "correlation_id": "stale-review",
                "ai_result": "stale",
            })

        self.assertEqual(listing.analytics_results["review_correlation_id"], "current-review")
        self.assertNotIn("ai_report", listing.analytics_results)
        session.commit.assert_not_awaited()

    async def test_stale_moderation_result_does_not_change_listing_status(self) -> None:
        listing = make_listing(status="on_moderation", review_correlation_id="current-review")
        session = Mock()
        session.get = AsyncMock(return_value=None)
        session.scalar = AsyncMock(return_value=listing)
        session.commit = AsyncMock()
        session_context = AsyncMock()
        session_context.__aenter__.return_value = session

        with patch("app.rabbitmq.moderation_consumer.AsyncSessionLocal", return_value=session_context):
            await ModerationEventsConsumer()._apply({
                "event": "moderation.listing.approved",
                "listing_id": str(listing.id),
                "review_correlation_id": "stale-review",
            })

        self.assertEqual(listing.status, "on_moderation")
        session.commit.assert_not_awaited()

    async def test_edit_updates_only_submitted_fields(self) -> None:
        listing = make_listing(status="draft")
        listing.business_name = "Original"
        listing.city = "Москва"
        service = BusinessListingService(self.session)
        service.get = AsyncMock(return_value=listing)

        await service.update_draft(
            listing.user_id,
            listing.id,
            BusinessListingDraft(business_name="Updated"),
        )

        self.assertEqual(listing.business_name, "Updated")
        self.assertEqual(listing.city, "Москва")
        self.assertEqual(self.session.add.call_count, 0)


if __name__ == "__main__":
    unittest.main()