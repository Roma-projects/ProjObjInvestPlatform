"""Regression tests for moderation decisions sent to Listing."""

import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@localhost/test")
os.environ.setdefault("RABBITMQ_URL", "amqp://test:test@localhost/")
os.environ.setdefault("GATEWAY_SHARED_SECRET", "test-gateway-secret-that-is-long-enough")
os.environ.setdefault("AUTH_MODERATION_SECRET", "test-auth-secret-that-is-long-enough")
os.environ.setdefault("LISTING_MODERATION_SECRET", "test-listing-secret-that-is-long-enough")

from app.schemas.moderation import DecisionBody
from app.database import Base  # noqa: F401
from app.services.moderation_service import ModerationService


class ModerationDecisionEventTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.session = Mock()
        self.service = ModerationService(self.session)
        self.case = SimpleNamespace(
            listing_id=uuid4(),
            seller_id=uuid4(),
            verification_level="deep",
            listing_snapshot={"review_correlation_id": "review-cycle-42"},
        )

    def test_listing_decision_event_contains_current_review_correlation_id(self) -> None:
        self.service._add_listing_event("moderation.listing.approved", self.case)

        event = self.session.add.call_args.args[0]
        self.assertEqual(event.routing_key, "moderation.listing.approved")
        self.assertEqual(event.payload["review_correlation_id"], "review-cycle-42")
        self.assertEqual(event.payload["listing_id"], str(self.case.listing_id))

    def test_decision_event_keeps_missing_review_id_explicit(self) -> None:
        self.case.listing_snapshot = {}

        self.service._add_listing_event(
            "moderation.listing.rejected", self.case, "Недостаточно данных."
        )

        event = self.session.add.call_args.args[0]
        self.assertIsNone(event.payload["review_correlation_id"])
        self.assertEqual(event.payload["user_safe_reason"], "Недостаточно данных.")

    async def test_blocked_seller_decision_includes_current_review_id(self) -> None:
        self.case.status = "pending"
        self.case.decision = None
        self.case.decision_reason = None
        self.case.decision_by = None
        self.case.decided_at = None
        self.session.scalar = AsyncMock(side_effect=[self.case, uuid4()])
        self.session.flush = AsyncMock()

        await self.service.decide(
            uuid4(), DecisionBody(verdict="approve"), uuid4()
        )

        event = self.session.add.call_args.args[0]
        self.assertEqual(event.routing_key, "moderation.listing.rejected")
        self.assertEqual(event.payload["review_correlation_id"], "review-cycle-42")
        self.assertEqual(self.case.status, "blocked")

    async def test_manual_approval_decision_includes_current_review_id(self) -> None:
        self.case.status = "pending"
        self.case.decision = None
        self.case.decision_reason = None
        self.case.decision_by = None
        self.case.decided_at = None
        self.case.document_refs = {}
        self.session.scalar = AsyncMock(side_effect=[self.case, None])
        self.session.flush = AsyncMock()

        await self.service.decide(
            uuid4(), DecisionBody(verdict="approve"), uuid4()
        )

        event = self.session.add.call_args.args[0]
        self.assertEqual(event.routing_key, "moderation.listing.approved")
        self.assertEqual(event.payload["review_correlation_id"], "review-cycle-42")
        self.assertEqual(self.case.status, "approved")

    async def test_manual_rejection_decision_includes_current_review_id(self) -> None:
        self.case.status = "pending"
        self.case.decision = None
        self.case.decision_reason = None
        self.case.decision_by = None
        self.case.decided_at = None
        self.case.document_refs = {}
        self.session.scalar = AsyncMock(side_effect=[self.case, None])
        self.session.flush = AsyncMock()

        await self.service.decide(
            uuid4(), DecisionBody(verdict="reject", reason="Недостаточно документов."), uuid4()
        )

        event = self.session.add.call_args.args[0]
        self.assertEqual(event.routing_key, "moderation.listing.rejected")
        self.assertEqual(event.payload["review_correlation_id"], "review-cycle-42")
        self.assertEqual(self.case.status, "rejected")

    async def test_catalog_removal_event_includes_current_review_id(self) -> None:
        self.case.status = "approved"
        self.case.decision = None
        self.case.decision_reason = None
        self.case.decision_by = None
        self.case.decided_at = None
        self.session.scalar = AsyncMock(return_value=self.case)
        self.session.flush = AsyncMock()

        await self.service.remove_from_catalog(self.case.listing_id, "Нарушение правил.", uuid4())

        event = self.session.add.call_args.args[0]
        self.assertEqual(event.routing_key, "moderation.listing.removed")
        self.assertEqual(event.payload["review_correlation_id"], "review-cycle-42")
        self.assertEqual(self.case.status, "removed")


if __name__ == "__main__":
    unittest.main()