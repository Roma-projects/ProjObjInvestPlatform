"""Regression tests: Docker log framing, secret masking and the service whitelist."""

import struct
import unittest
from unittest.mock import AsyncMock, MagicMock

import httpx

from app import docker_logs


def frame(stream_type: int, text: str) -> bytes:
    payload = text.encode()
    return bytes([stream_type, 0, 0, 0]) + struct.pack(">I", len(payload)) + payload


class DecodeTests(unittest.TestCase):
    def test_decodes_stdout_and_stderr_frames(self) -> None:
        raw = frame(1, "hello\n") + frame(2, "boom\n")
        self.assertEqual(docker_logs.decode_multiplexed(raw), [("stdout", "hello\n"), ("stderr", "boom\n")])

    def test_truncated_trailing_frame_is_ignored(self) -> None:
        raw = frame(1, "ok\n") + bytes([1, 0, 0, 0, 0, 0, 0, 50]) + b"short"
        self.assertEqual(docker_logs.decode_multiplexed(raw), [("stdout", "ok\n")])

    def test_empty_input_returns_no_frames(self) -> None:
        self.assertEqual(docker_logs.decode_multiplexed(b""), [])


class LineParsingTests(unittest.TestCase):
    def test_timestamp_is_split_from_message(self) -> None:
        frames = [("stdout", "2026-12-23T10:00:00.123Z INFO started\n")]
        rows = docker_logs.parse_log_lines(frames)
        self.assertEqual(rows, [{"at": "2026-12-23T10:00:00.123Z", "stream": "stdout", "message": "INFO started"}])

    def test_line_without_timestamp_keeps_full_text(self) -> None:
        rows = docker_logs.parse_log_lines([("stderr", "Traceback (most recent call last):\n")])
        self.assertEqual(rows[0]["at"], "")
        self.assertEqual(rows[0]["message"], "Traceback (most recent call last):")

    def test_only_last_lines_are_kept(self) -> None:
        text = "".join(f"line {i}\n" for i in range(docker_logs.MAX_LINES + 50))
        rows = docker_logs.parse_log_lines([("stdout", text)])
        self.assertEqual(len(rows), docker_logs.MAX_LINES)
        self.assertEqual(rows[-1]["message"], f"line {docker_logs.MAX_LINES + 49}")


class MaskingTests(unittest.TestCase):
    def test_masks_authorization_and_password_values(self) -> None:
        self.assertNotIn("abc123", docker_logs.mask_secrets("Authorization: Bearer abc123"))
        masked = docker_logs.mask_secrets("db password=hunter2 ok")
        self.assertNotIn("hunter2", masked)
        self.assertIn("password=***", masked)

    def test_masks_connection_string_passwords_but_keeps_host(self) -> None:
        masked = docker_logs.mask_secrets("connecting postgresql+asyncpg://auth:s3cr3t@postgres:5432/db")
        self.assertNotIn("s3cr3t", masked)
        self.assertIn("@postgres:5432/db", masked)

    def test_masks_rabbitmq_url(self) -> None:
        masked = docker_logs.mask_secrets("amqp://app:topsecret@rabbitmq:5672/")
        self.assertNotIn("topsecret", masked)

    def test_plain_lines_are_not_altered(self) -> None:
        self.assertEqual(docker_logs.mask_secrets("listing 42 published"), "listing 42 published")

    def test_overlong_line_is_truncated(self) -> None:
        masked = docker_logs.mask_secrets("x" * 2000)
        self.assertLessEqual(len(masked), docker_logs.MAX_LINE_CHARS + 1)


class WhitelistTests(unittest.IsolatedAsyncioTestCase):
    async def test_unknown_service_is_rejected_before_any_network_call(self) -> None:
        client = MagicMock()
        client.get = AsyncMock()
        with self.assertRaises(docker_logs.UnknownService):
            await docker_logs.fetch_service_logs(client, "postgres", 50)
        client.get.assert_not_called()

    async def test_resolves_container_and_returns_lines(self) -> None:
        containers = MagicMock()
        containers.raise_for_status = MagicMock()
        containers.json = MagicMock(return_value=[{"Id": "abc", "State": "running"}])
        logs = MagicMock()
        logs.raise_for_status = MagicMock()
        logs.content = frame(1, "2026-12-23T10:00:00Z ready\n")
        client = MagicMock()
        client.get = AsyncMock(side_effect=[containers, logs])
        result = await docker_logs.fetch_service_logs(client, "auth-service", 50)
        self.assertTrue(result["container_found"])
        self.assertEqual(result["lines"][0]["message"], "ready")
        second_url = client.get.await_args_list[1].args[0]
        self.assertTrue(second_url.endswith("/containers/abc/logs"))

    async def test_proxy_failure_becomes_logs_unavailable(self) -> None:
        client = MagicMock()
        client.get = AsyncMock(side_effect=httpx.ConnectError("no proxy"))
        with self.assertRaises(docker_logs.LogsUnavailable):
            await docker_logs.fetch_service_logs(client, "auth-service", 50)


if __name__ == "__main__":
    unittest.main()
