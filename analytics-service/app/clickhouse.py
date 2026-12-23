"""Minimal ClickHouse HTTP client for analytics history (no ORM, no extra dependencies).

Writes use ``INSERT ... FORMAT JSONEachRow`` and reads use parameterised queries
(``{name:Type}`` placeholders sent as ``param_name`` URL arguments), so no user input is ever
concatenated into SQL. Credentials come from environment variables and are never logged.
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterable, Mapping
from typing import Any

import httpx

CLICKHOUSE_URL = os.environ.get("CLICKHOUSE_URL", "http://clickhouse:8123").rstrip("/")
CLICKHOUSE_DB = os.environ.get("CLICKHOUSE_DB", "analytics")
# Two accounts with separate rights: the writer inserts (collector), the reader only selects (history API).
CLICKHOUSE_WRITER_USER = os.environ.get("CLICKHOUSE_USER", "analytics_writer")
CLICKHOUSE_WRITER_PASSWORD = os.environ.get("CLICKHOUSE_PASSWORD", "")
CLICKHOUSE_READER_USER = os.environ.get("CLICKHOUSE_READER_USER", "analytics_reader")
CLICKHOUSE_READER_PASSWORD = os.environ.get("CLICKHOUSE_READER_PASSWORD", "")


class ClickHouseUnavailable(Exception):
    """Raised when ClickHouse cannot be reached or rejects a statement."""


def _writer_auth() -> tuple[str, str]:
    return CLICKHOUSE_WRITER_USER, CLICKHOUSE_WRITER_PASSWORD


def _reader_auth() -> tuple[str, str]:
    return CLICKHOUSE_READER_USER, CLICKHOUSE_READER_PASSWORD


async def execute(client: httpx.AsyncClient, sql: str, params: Mapping[str, str] | None = None) -> None:
    """Run a statement that returns nothing (DDL). Uses the writer account, which owns CREATE TABLE."""
    query_params = {"database": CLICKHOUSE_DB}
    for key, value in (params or {}).items():
        query_params[f"param_{key}"] = value
    try:
        response = await client.post(
            CLICKHOUSE_URL, params=query_params, content=sql.encode("utf-8"), auth=_writer_auth(),
        )
        response.raise_for_status()
    except httpx.HTTPError as exc:
        raise ClickHouseUnavailable("ClickHouse statement failed") from exc


async def insert_rows(client: httpx.AsyncClient, table: str, rows: Iterable[Mapping[str, Any]]) -> int:
    """Insert rows as JSONEachRow with the writer account. Table names come from code constants only."""
    body = "\n".join(json.dumps(row, ensure_ascii=False, separators=(",", ":")) for row in rows)
    if not body:
        return 0
    query = f"INSERT INTO {table} FORMAT JSONEachRow"
    try:
        response = await client.post(
            CLICKHOUSE_URL,
            params={"database": CLICKHOUSE_DB, "query": query},
            content=body.encode("utf-8"),
            auth=_writer_auth(),
        )
        response.raise_for_status()
    except httpx.HTTPError as exc:
        raise ClickHouseUnavailable("ClickHouse insert failed") from exc
    return body.count("\n") + 1


async def select_rows(
    client: httpx.AsyncClient, sql: str, params: Mapping[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Run a SELECT with the reader account and return rows as dictionaries (JSONEachRow output)."""
    query_params = {"database": CLICKHOUSE_DB, "query": sql + " FORMAT JSONEachRow"}
    for key, value in (params or {}).items():
        query_params[f"param_{key}"] = value
    try:
        response = await client.get(CLICKHOUSE_URL, params=query_params, auth=_reader_auth())
        response.raise_for_status()
    except httpx.HTTPError as exc:
        raise ClickHouseUnavailable("ClickHouse query failed") from exc
    return [json.loads(line) for line in response.text.splitlines() if line.strip()]
