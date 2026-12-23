"""Regression tests: a committed moderation result must wake the outbox dispatcher at once."""

import asyncio
import unittest
from unittest.mock import AsyncMock, patch

from app.services import business_listing_service as service


class OutboxWakeupTests(unittest.IsolatedAsyncioTestCase):
    def tearDown(self) -> None:
        service._outbox_wakeup = None

    async def test_wake_is_safe_before_dispatcher_starts(self) -> None:
        service._outbox_wakeup = None
        service.wake_outbox_dispatcher()  # must not raise

    async def test_wake_sets_event_used_by_dispatcher(self) -> None:
        service._outbox_wakeup = asyncio.Event()
        self.assertFalse(service._outbox_wakeup.is_set())
        service.wake_outbox_dispatcher()
        self.assertTrue(service._outbox_wakeup.is_set())

    async def test_dispatcher_cycles_on_wakeup_before_fallback_poll(self) -> None:
        stop = asyncio.Event()
        cycle_times: list[float] = []
        loop = asyncio.get_running_loop()

        session = AsyncMock()
        session.__aenter__.return_value = session
        session.__aexit__.return_value = False
        session.scalars = AsyncMock(return_value=[])

        def record_cycle(*_args, **_kwargs):
            cycle_times.append(loop.time())
            return session

        with patch.object(service, "AsyncSessionLocal", side_effect=record_cycle):
            task = asyncio.create_task(service.run_outbox_dispatcher(stop))
            await asyncio.sleep(0.05)  # first cycle runs, then it waits on the event
            wake_at = loop.time()
            service.wake_outbox_dispatcher()
            await asyncio.sleep(0.2)  # well below the 1-second fallback poll
            stop.set()
            service.wake_outbox_dispatcher()
            await asyncio.wait_for(task, timeout=3)

        self.assertGreaterEqual(len(cycle_times), 2)
        second_cycle_delay = cycle_times[1] - wake_at
        self.assertLess(second_cycle_delay, 0.5, "dispatcher must not wait for the 1-second poll")


if __name__ == "__main__":
    unittest.main()
