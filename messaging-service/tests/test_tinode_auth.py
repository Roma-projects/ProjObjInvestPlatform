"""Regression tests for provisioning and linking Tinode accounts."""

import json
import os
import unittest
from unittest.mock import AsyncMock, patch
from uuid import UUID

os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@localhost/test")
os.environ.setdefault("TINODE_API_KEY", "test-api-key")
os.environ.setdefault("TINODE_AUTH_BRIDGE_SECRET", "b" * 40)
os.environ.setdefault("GATEWAY_SHARED_SECRET", "g" * 40)
os.environ.setdefault("AUTH_MODERATION_SECRET", "m" * 40)

from app import api


USER_ID = UUID("aeb31c82-542c-4ac6-b037-f72ab733ee36")
RAW_TINODE_UID = "AbCdEfGh123"
TINODE_UID = f"usr{RAW_TINODE_UID}"
BRIDGE_SECRET = os.environ["TINODE_AUTH_BRIDGE_SECRET"]


def make_request(payload: dict) -> api.Request:
    body = json.dumps(payload).encode()
    delivered = False

    async def receive() -> dict:
        nonlocal delivered
        if delivered:
            return {"type": "http.request", "body": b"", "more_body": False}
        delivered = True
        return {"type": "http.request", "body": body, "more_body": False}

    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": "/tinode-auth",
        "raw_path": b"/tinode-auth",
        "query_string": b"",
        "headers": [(b"content-type", b"application/json")],
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }
    return api.Request(scope, receive)


class TinodeAuthProvisioningTests(unittest.IsolatedAsyncioTestCase):
    async def test_first_login_links_uid_and_repeat_login_uses_tinode_wire_uid(self) -> None:
        profile = {"first_name": "Иван", "last_name": "Тестов", "email": "ivan@example.test"}
        with patch.object(api, "_identity_for_jwt_secret", new=AsyncMock(return_value=(profile, USER_ID, None))), \
             patch.object(api, "bind_tinode_uid", new=AsyncMock()) as bind_uid:
            first = await api.tinode_auth(
                "auth", BRIDGE_SECRET, make_request({"secret": "encoded-app-token"})
            )
            self.assertIn("newacc", first.body.decode())
            self.assertIsNone(json.loads(first.body)["rec"].get("uid"))

            linked = await api.tinode_auth(
                "link",
                BRIDGE_SECRET,
                make_request({"secret": "encoded-app-token", "rec": {"uid": RAW_TINODE_UID}}),
            )
            self.assertEqual(json.loads(linked.body), {})
            bind_uid.assert_awaited_once_with(USER_ID, TINODE_UID)

        with patch.object(api, "_identity_for_jwt_secret", new=AsyncMock(return_value=(profile, USER_ID, TINODE_UID))):
            repeated = await api.tinode_auth(
                "auth", BRIDGE_SECRET, make_request({"secret": "encoded-app-token"})
            )

        self.assertEqual(json.loads(repeated.body)["rec"]["uid"], RAW_TINODE_UID)

    async def test_link_rejects_malformed_tinode_uid(self) -> None:
        profile = {"first_name": "Иван"}
        with patch.object(api, "_identity_for_jwt_secret", new=AsyncMock(return_value=(profile, USER_ID, None))), \
             patch.object(api, "bind_tinode_uid", new=AsyncMock()) as bind_uid:
            with self.assertRaises(api.HTTPException) as raised:
                await api.tinode_auth(
                    "link",
                    BRIDGE_SECRET,
                    make_request({"secret": "encoded-app-token", "rec": {"uid": "invalid"}}),
                )

        self.assertEqual(raised.exception.status_code, 422)
        bind_uid.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()