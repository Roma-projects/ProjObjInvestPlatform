"""Regression tests for applying fresh moderator decisions in Listing."""

import unittest
from datetime import datetime, timezone
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from app.database import Base  # noqa: F401
from app.models.business_listing import BusinessListing
from app.models.outbox import OutboxEvent
from app.rabbitmq.moderation_consumer import ModerationEventsConsumer


def make_listing(status: str, review_correlation_id: str) -> BusinessListing:
    return BusinessListing(
        id=uuid4(),
        user_id=uuid4(),
        status=status,
        verification_status="basic",
        created_at=datetime.now(timezone.utc),
        updated_at=datetime.now(timezone.utc),
        files={},
        documents={},
        analytics_results={"review_correlation_id": review_correlation_id},
    )


class ModerationResultApplicationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.session = Mock()
        self.session.get = AsyncMock(return_value=None)
        self.session.scalar = AsyncMock()
        self.session.add = Mock()
        self.session.commit = AsyncMock()
        self.session_context = AsyncMock()
        self.session_context.__aenter__.return_value = self.session

    async def test_current_approval_publishes_listing(self) -> None:
        listing = make_listing("on_moderation", "current-review")
        self.session.scalar.return_value = listing

        with (
            patch("app.rabbitmq.moderation_consumer.AsyncSessionLocal", return_value=self.session_context),
            patch("app.rabbitmq.moderation_consumer._public_data", return_value={"business_name": "Кофейня"}),
        ):
            await ModerationEventsConsumer()._apply({
                "event": "moderation.listing.approved",
                "listing_id": str(listing.id),
                "review_correlation_id": "current-review",
                "verification_level": "deep",
            })

        self.assertEqual(listing.status, "published")
        self.assertEqual(listing.verification_status, "deep")
        self.assertEqual(listing.analytics_results["final_decision"], "approved")
        event = self.session.add.call_args.args[0]
        self.assertIsInstance(event, OutboxEvent)
        self.assertEqual(event.routing_key, "listing.creation.completed")
        self.session.commit.assert_awaited_once()

    async def test_current_rejection_updates_listing_status(self) -> None:
        listing = make_listing("on_moderation", "current-review")
        self.session.scalar.return_value = listing

        with patch("app.rabbitmq.moderation_consumer.AsyncSessionLocal", return_value=self.session_context):
            await ModerationEventsConsumer()._apply({
                "event": "moderation.listing.rejected",
                "listing_id": str(listing.id),
                "review_correlation_id": "current-review",
                "user_safe_reason": "Недостаточно документов.",
            })

        self.assertEqual(listing.status, "rejected")
        self.assertEqual(listing.analytics_results["final_decision"], "rejected")
        self.assertEqual(self.session.add.call_args.args[0].routing_key, "listing.rejected")
        self.session.commit.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()