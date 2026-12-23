"""Regression tests for the moderator role exposed to the chat UI.

The role must come only from the trusted internal Auth response and must be
normalised to a closed set, so a spoofed or missing value never grants a badge.
"""

import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@localhost/test")
os.environ.setdefault("TINODE_API_KEY", "test-api-key")
os.environ.setdefault("TINODE_AUTH_BRIDGE_SECRET", "b" * 40)
os.environ.setdefault("GATEWAY_SHARED_SECRET", "g" * 40)
os.environ.setdefault("AUTH_MODERATION_SECRET", "m" * 40)

from app import api


USER_ID = UUID("aeb31c82-542c-4ac6-b037-f72ab733ee36")
GATEWAY_SECRET = os.environ["GATEWAY_SHARED_SECRET"]


def make_request() -> MagicMock:
    request = MagicMock()
    request.headers = {"X-Gateway-Token": GATEWAY_SECRET}
    return request


def auth_response(payload: dict, status_code: int = 200) -> MagicMock:
    response = MagicMock()
    response.status_code = status_code
    response.json.return_value = payload
    return response


def patched_client(response: MagicMock):
    client = AsyncMock()
    client.__aenter__.return_value = client
    client.__aexit__.return_value = False
    client.get.return_value = response
    return patch.object(api.httpx, "AsyncClient", return_value=client)


class RoleLookupTests(unittest.IsolatedAsyncioTestCase):
    async def lookup_role(self, payload: dict) -> str:
        with patched_client(auth_response(payload)):
            profile = await api._lookup_profile(make_request(), USER_ID)
        return profile["role"]

    async def test_moderator_role_is_exposed(self):
        self.assertEqual(await self.lookup_role({"first_name": "A", "last_name": "B", "role": "moderator"}), "moderator")

    async def test_user_role_is_exposed_as_user(self):
        self.assertEqual(await self.lookup_role({"first_name": "A", "role": "user"}), "user")

    async def test_missing_role_defaults_to_user(self):
        self.assertEqual(await self.lookup_role({"first_name": "A"}), "user")

    async def test_unexpected_role_value_is_not_trusted(self):
        self.assertEqual(await self.lookup_role({"role": "admin"}), "user")
        self.assertEqual(await self.lookup_role({"role": "Moderator"}), "user")
        self.assertEqual(await self.lookup_role({"role": None}), "user")

    async def test_profile_names_are_still_returned(self):
        with patched_client(auth_response({"first_name": "Анна", "last_name": "Иванова", "role": "moderator"})):
            profile = await api._lookup_profile(make_request(), USER_ID)
        self.assertEqual(profile["first_name"], "Анна")
        self.assertEqual(profile["last_name"], "Иванова")


if __name__ == "__main__":
    unittest.main()
