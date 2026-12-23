"""Read recent container logs through the read-only Docker socket proxy.

Security rules implemented here:
- only services from MONITORED_SERVICES can be requested (no arbitrary container names);
- the caller never supplies container IDs: the container is resolved by its compose service label;
- log lines are truncated and common secret patterns are masked before leaving the service.
"""

from __future__ import annotations

import os
import re
import struct
from typing import Any

import httpx

from app.metrics import MONITORED_SERVICES

DOCKER_PROXY_URL = os.environ.get("DOCKER_LOGS_PROXY_URL", "http://docker-logs-proxy:2375").rstrip("/")
PROJECT_LABEL = "com.docker.compose.project"
SERVICE_LABEL = "com.docker.compose.service"
MAX_LINES = 200
MAX_LINE_CHARS = 500

# Each pattern keeps its prefix (group 1) and optional suffix (group 2), replacing only the secret value.
_SECRET_PATTERNS = [
    re.compile(r"(?i)(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;\"']+"),
    re.compile(r"(?i)((?:password|passwd|secret|token|api[_-]?key|private[_-]?key)[\w-]*\s*[:=]\s*)[^\s,;\"']+"),
    re.compile(r"(?i)((?:postgres(?:ql)?(?:\+\w+)?|amqp|redis|mongodb(?:\+srv)?)://[^:\s/]*:)[^@\s]+(@)"),
]


class LogsUnavailable(Exception):
    """Docker proxy is unreachable or refused the request."""


class UnknownService(Exception):
    """Requested name is not on the dashboard whitelist."""


def _mask_match(match: re.Match[str]) -> str:
    suffix = match.group(2) if match.re.groups >= 2 and match.group(2) else ""
    return f"{match.group(1)}***{suffix}"


def mask_secrets(line: str) -> str:
    masked = line
    for pattern in _SECRET_PATTERNS:
        masked = pattern.sub(_mask_match, masked)
    if len(masked) > MAX_LINE_CHARS:
        masked = masked[:MAX_LINE_CHARS] + "…"
    return masked


def decode_multiplexed(raw: bytes) -> list[tuple[str, str]]:
    """Decode Docker's 8-byte-header stream into (stream, text) pairs.

    Header: [stream_type(1), 0, 0, 0, size(4, big-endian)]. stream 1 = stdout, 2 = stderr.
    A truncated trailing frame is ignored instead of raising.
    """
    frames: list[tuple[str, str]] = []
    offset = 0
    while offset + 8 <= len(raw):
        stream_type = raw[offset]
        (size,) = struct.unpack(">I", raw[offset + 4: offset + 8])
        start = offset + 8
        end = start + size
        if end > len(raw):
            break
        stream = "stderr" if stream_type == 2 else "stdout"
        frames.append((stream, raw[start:end].decode("utf-8", errors="replace")))
        offset = end
    return frames


def parse_log_lines(frames: list[tuple[str, str]]) -> list[dict[str, str]]:
    """Split frames into lines, keeping the Docker timestamp prefix when present."""
    rows: list[dict[str, str]] = []
    for stream, text in frames:
        for line in text.splitlines():
            if not line.strip():
                continue
            timestamp, _, message = line.partition(" ")
            if re.match(r"^\d{4}-\d{2}-\d{2}T", timestamp):
                rows.append({"at": timestamp, "stream": stream, "message": mask_secrets(message)})
            else:
                rows.append({"at": "", "stream": stream, "message": mask_secrets(line)})
    return rows[-MAX_LINES:]


async def _resolve_container_id(client: httpx.AsyncClient, service: str) -> str | None:
    filters = '{"label": ["%s=%s"]}' % (SERVICE_LABEL, service)
    try:
        response = await client.get(f"{DOCKER_PROXY_URL}/containers/json", params={"all": "1", "filters": filters})
        response.raise_for_status()
        containers: list[dict[str, Any]] = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise LogsUnavailable("docker proxy is unavailable") from exc
    if not containers:
        return None
    running = [c for c in containers if c.get("State") == "running"]
    chosen = (running or containers)[0]
    return chosen.get("Id")


async def fetch_service_logs(client: httpx.AsyncClient, service: str, limit: int = 100) -> dict[str, Any]:
    if service not in MONITORED_SERVICES:
        raise UnknownService(service)
    limit = max(10, min(limit, MAX_LINES))
    container_id = await _resolve_container_id(client, service)
    if container_id is None:
        return {"service": service, "lines": [], "container_found": False}
    try:
        response = await client.get(
            f"{DOCKER_PROXY_URL}/containers/{container_id}/logs",
            params={"stdout": "1", "stderr": "1", "tail": str(limit), "timestamps": "1"},
        )
        response.raise_for_status()
    except httpx.HTTPError as exc:
        raise LogsUnavailable("docker proxy refused the logs request") from exc
    lines = parse_log_lines(decode_multiplexed(response.content))
    return {"service": service, "lines": lines, "container_found": True}
