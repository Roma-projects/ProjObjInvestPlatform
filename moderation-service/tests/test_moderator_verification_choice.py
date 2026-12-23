"""Regression tests: the moderator's verification choice must reach the saved case."""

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


class ModeratorVerificationChoiceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.session = Mock()
        self.session.flush = AsyncMock()
        self.service = ModerationService(self.session)
        self.case = SimpleNamespace(
            id=uuid4(),
            listing_id=uuid4(),
            seller_id=uuid4(),
            status="pending",
            verification_level="basic",
            decision=None,
            decision_reason=None,
            decision_by=None,
            decided_at=None,
            document_refs={},
            listing_snapshot={"review_correlation_id": "review-cycle-7"},
        )
        self.session.scalar = AsyncMock(side_effect=[self.case, None])

    async def test_deep_choice_without_passport_is_saved(self) -> None:
        await self.service.decide(
            self.case.id, DecisionBody(verdict="approve", verification_level="deep"), uuid4()
        )

        self.assertEqual(self.case.status, "approved")
        self.assertEqual(self.case.verification_level, "deep")

    async def test_basic_choice_without_passport_stays_basic(self) -> None:
        await self.service.decide(
            self.case.id, DecisionBody(verdict="approve", verification_level="basic"), uuid4()
        )

        self.assertEqual(self.case.verification_level, "basic")

    async def test_passport_forces_deep_even_when_basic_is_chosen(self) -> None:
        self.case.document_refs = {"passport_copy_doc": "passport.pdf"}

        await self.service.decide(
            self.case.id, DecisionBody(verdict="approve", verification_level="basic"), uuid4()
        )

        self.assertEqual(self.case.verification_level, "deep")


if __name__ == "__main__":
    unittest.main()
