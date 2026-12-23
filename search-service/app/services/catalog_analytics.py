"""Pure aggregation for catalog analytics. Input is a list of public catalog summaries only.

Only publication time, business type and verification level are read; no personal data,
prices or documents reach this module, so the dashboard cannot leak listing content.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

RANGE_HOURS = {"24h": 24, "7d": 24 * 7, "30d": 24 * 30}
BUCKET_HOURS = {"24h": 1, "7d": 24, "30d": 24}


@dataclass(frozen=True)
class CatalogRow:
    business_type: str | None
    verification_status: str | None
    published_at: datetime | None


def _bucket_start(moment: datetime, step_hours: int, origin: datetime) -> datetime:
    delta_hours = int((moment - origin).total_seconds() // 3600)
    return origin + timedelta(hours=(delta_hours // step_hours) * step_hours)


def summarize_catalog(rows: list[CatalogRow], range_key: str, now: datetime | None = None) -> dict:
    if range_key not in RANGE_HOURS:
        raise ValueError("unsupported range")
    now = now or datetime.now(timezone.utc)
    start = now - timedelta(hours=RANGE_HOURS[range_key])
    step = BUCKET_HOURS[range_key]

    published = [row for row in rows if row.published_at is not None and row.published_at >= start]
    undated = sum(1 for row in rows if row.published_at is None)

    buckets: dict[datetime, int] = {}
    cursor = _bucket_start(start, step, start)
    while cursor <= now:
        buckets[cursor] = 0
        cursor += timedelta(hours=step)
    for row in published:
        key = _bucket_start(row.published_at, step, start)
        if key in buckets:
            buckets[key] += 1

    return {
        "range": range_key,
        "generated_at": now.isoformat(),
        "published_in_range": len(published),
        # Listings published before publication dates were recorded have no date; reported, not guessed.
        "undated_listings": undated,
        "business_types": dict(Counter(row.business_type or "unknown" for row in published)),
        "verification_levels": dict(Counter(row.verification_status or "unknown" for row in published)),
        "series": [{"at": key.isoformat(), "published": value} for key, value in sorted(buckets.items())],
        "bucket_hours": step,
    }
