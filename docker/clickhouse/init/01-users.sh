#!/bin/sh
# ClickHouse first-start bootstrap (runs once, when the data volume is empty).
#
# Creates the analytics database and two least-privilege users:
#   analytics_writer  — INSERT and CREATE TABLE in analytics only (used by the collector)
#   analytics_reader  — SELECT in analytics only (used by the history API)
# The admin account is CLICKHOUSE_USER (default: default). Its password is CLICKHOUSE_PASSWORD.
# Passwords come from the environment (root .env) and are never written to disk by this script.
set -eu

: "${CLICKHOUSE_WRITER_PASSWORD:?CLICKHOUSE_WRITER_PASSWORD is required}"
: "${CLICKHOUSE_READER_PASSWORD:?CLICKHOUSE_READER_PASSWORD is required}"

clickhouse client --user "${CLICKHOUSE_USER:-default}" --password "${CLICKHOUSE_PASSWORD:-}" --multiquery <<SQL
CREATE DATABASE IF NOT EXISTS analytics;

CREATE USER IF NOT EXISTS analytics_writer IDENTIFIED WITH sha256_password BY '${CLICKHOUSE_WRITER_PASSWORD}';
CREATE USER IF NOT EXISTS analytics_reader IDENTIFIED WITH sha256_password BY '${CLICKHOUSE_READER_PASSWORD}';

GRANT SELECT, INSERT, CREATE TABLE ON analytics.* TO analytics_writer;
GRANT SELECT ON analytics.* TO analytics_reader;
SQL
