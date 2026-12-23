"""Pure aggregation for the moderator analytics dashboard.

The database layer supplies plain rows; this module turns them into metrics so the logic
can be unit-tested without PostgreSQL. Nothing here accepts client input beyond the
already-validated range.
"""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from statistics import median

RANGE_HOURS = {"24h": 24, "7d": 24 * 7, "30d": 24 * 30}
BUCKET_HOURS = {"24h": 1, "7d": 24, "30d": 24}
DECIDED_STATUSES = {"approved", "auto_approved", "rejected", "removed", "blocked"}


@dataclass(frozen=True)
class CaseRow:
    status: str
    verification_level: str
    created_at: datetime
    decided_at: datetime | None
    decision: str | None


def _bucket_start(moment: datetime, step_hours: int, origin: datetime) -> datetime:
    delta_hours = int((moment - origin).total_seconds() // 3600)
    return origin + timedelta(hours=(delta_hours // step_hours) * step_hours)


def _percentile(values: list[float], fraction: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, round(fraction * (len(ordered) - 1))))
    return round(ordered[index], 1)


def summarize(rows: list[CaseRow], range_key: str, now: datetime | None = None) -> dict:
    if range_key not in RANGE_HOURS:
        raise ValueError("unsupported range")
    now = now or datetime.now(timezone.utc)
    start = now - timedelta(hours=RANGE_HOURS[range_key])
    step = BUCKET_HOURS[range_key]

    in_range = [row for row in rows if row.created_at >= start]
    # A case created before the window but decided inside it still counts as a decision now.
    decided = [row for row in rows if row.decided_at is not None and row.decided_at >= start]

    buckets: dict[datetime, dict[str, int]] = {}
    cursor = _bucket_start(start, step, start)
    while cursor <= now:
        buckets[cursor] = {"incoming": 0, "decided": 0}
        cursor += timedelta(hours=step)
    for row in in_range:
        key = _bucket_start(row.created_at, step, start)
        if key in buckets:
            buckets[key]["incoming"] += 1
    for row in decided:
        key = _bucket_start(row.decided_at, step, start)
        if key in buckets:
            buckets[key]["decided"] += 1

    decision_counts = Counter(row.status for row in decided)
    durations_min = [
        (row.decided_at - row.created_at).total_seconds() / 60
        for row in decided
        if row.decided_at and row.decided_at >= row.created_at
    ]
    total_decided = len(decided)
    rejected_like = decision_counts["rejected"] + decision_counts["removed"] + decision_counts["blocked"]

    return {
        "range": range_key,
        "generated_at": now.isoformat(),
        "queue_now": sum(1 for row in rows if row.status == "pending"),
        "incoming": len(in_range),
        "decided": total_decided,
        "approval_rate": round((decision_counts["approved"] + decision_counts["auto_approved"]) / total_decided * 100, 1) if total_decided else None,
        "rejection_rate": round(rejected_like / total_decided * 100, 1) if total_decided else None,
        "decision_breakdown": {status: decision_counts.get(status, 0) for status in sorted(DECIDED_STATUSES)},
        "decision_time_minutes": {
            "median": round(median(durations_min), 1) if durations_min else None,
            "p95": _percentile(durations_min, 0.95),
        },
        "verification_levels": dict(Counter(row.verification_level for row in in_range)),
        "series": [
            {"at": key.isoformat(), **value} for key, value in sorted(buckets.items())
        ],
        "bucket_hours": step,
    }
