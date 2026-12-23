import hmac
import re
from datetime import datetime, timedelta, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import String, cast, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.database import get_db
from app.models.user import User

settings = get_settings()
router = APIRouter(prefix="/internal/auth", tags=["internal auth"])


def _require_moderation_service(request: Request) -> None:
    supplied = request.headers.get("X-Moderation-Token", "")
    if not hmac.compare_digest(supplied, settings.moderation_service_shared_secret):
        raise HTTPException(status_code=403, detail="Moderation service required")


@router.get("/users/search")
async def search_users(
    request: Request,
    q: str = Query(min_length=2, max_length=200),
    limit: int = Query(default=25, ge=1, le=50),
    session: AsyncSession = Depends(get_db),
) -> list[dict]:
    """Search active profiles for the trusted moderation service only."""
    _require_moderation_service(request)
    normalized = " ".join(q.split())
    digits = "".join(char for char in normalized if char.isdigit())
    is_phone_query = bool(digits) and re.fullmatch(r"[\d\s()+.-]+", normalized) is not None
    terms = [] if is_phone_query else normalized.split(" ")
    profile_fields = (
        User.first_name,
        User.last_name,
        User.patronymic,
        User.email,
        User.phone,
        cast(User.user_id, String),
    )
    conditions = [
        or_(*(field.ilike(f"%{term}%") for field in profile_fields))
        for term in terms
    ]
    # Numeric phone searches ignore common punctuation and country prefixes.
    if is_phone_query:
        phone_digits = digits[1:] if len(digits) == 11 and digits[0] in "78" else digits
        conditions.append(func.regexp_replace(User.phone, r"\D", "", "g").ilike(f"%{phone_digits}%"))
    query = select(User).where(User.is_active.is_(True), *conditions).order_by(User.last_name, User.first_name).limit(limit)
    users = (await session.scalars(query)).all()
    return [
        {
            "user_id": str(user.user_id),
            "first_name": user.first_name,
            "last_name": user.last_name,
            "patronymic": user.patronymic,
            "email": user.email,
            "phone": user.phone,
            "is_banned": user.is_banned,
        }
        for user in users
    ]


def _require_analytics_service(request: Request) -> None:
    supplied = request.headers.get("X-Analytics-Token", "")
    if not hmac.compare_digest(supplied, settings.analytics_auth_secret):
        raise HTTPException(status_code=403, detail="Analytics service required")


@router.get("/analytics/summary")
async def users_analytics_summary(
    request: Request,
    days: int = Query(default=30, ge=7, le=90),
    session: AsyncSession = Depends(get_db),
) -> dict:
    """Aggregate user counts for the analytics dashboard. Returns counters only, never profile rows."""
    _require_analytics_service(request)
    now = datetime.now(timezone.utc)
    window_start = now - timedelta(days=days)

    totals = (await session.execute(select(
        func.count(User.id).label("total"),
        func.count(User.id).filter(User.is_active.is_(True), User.is_banned.is_(False)).label("active"),
        func.count(User.id).filter(User.is_banned.is_(True)).label("banned"),
        func.count(User.id).filter(User.email_verified.is_(True)).label("email_verified"),
        func.count(User.id).filter(User.role == "moderator").label("moderators"),
        func.count(User.id).filter(User.created_at >= window_start).label("registered_in_window"),
    ))).one()

    day_bucket = func.date_trunc("day", User.created_at)
    daily_rows = (await session.execute(
        select(day_bucket.label("day"), func.count(User.id).label("registered"))
        .where(User.created_at >= window_start)
        .group_by(day_bucket)
        .order_by(day_bucket)
    )).all()

    return {
        "generated_at": now.isoformat(),
        "days": days,
        "total": int(totals.total),
        "active": int(totals.active),
        "banned": int(totals.banned),
        "email_verified": int(totals.email_verified),
        "moderators": int(totals.moderators),
        "registered_in_window": int(totals.registered_in_window),
        "registrations_by_day": [
            {"at": row.day.astimezone(timezone.utc).isoformat(), "registered": int(row.registered)}
            for row in daily_rows
        ],
    }


@router.get("/users/{user_id}")
async def resolve_user_identity(user_id: UUID, request: Request, session: AsyncSession = Depends(get_db)) -> dict:
    """Resolve the stable public UUID to the legacy integer owner ID for trusted services."""
    _require_moderation_service(request)
    user = await session.scalar(select(User).where(User.user_id == user_id))
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")
    return {
        "user_id": str(user.user_id),
        "legacy_user_id": user.id,
        "first_name": user.first_name,
        "last_name": user.last_name,
        "avatar": user.avatar,
        "role": user.role,
    }


@router.get("/users")
async def resolve_users(
    request: Request,
    user_ids: list[UUID] = Query(min_length=1, max_length=100),
    session: AsyncSession = Depends(get_db),
) -> list[dict]:
    """Return profile fields for a bounded batch of users to the trusted moderation service."""
    _require_moderation_service(request)
    users = (await session.scalars(select(User).where(User.user_id.in_(set(user_ids))))).all()
    return [
        {
            "user_id": str(user.user_id),
            "first_name": user.first_name,
            "last_name": user.last_name,
            "patronymic": user.patronymic,
            "email": user.email,
            "phone": user.phone,
            "role": user.role,
        }
        for user in users
    ]


def _require_notification_service(request: Request) -> None:
    supplied = request.headers.get("X-Notification-Token", "")
    if not hmac.compare_digest(supplied, settings.notification_service_shared_secret):
        raise HTTPException(status_code=403, detail="Notification service required")


@router.get("/users/{user_id}/notification-target")
async def notification_target(user_id: UUID, request: Request, session: AsyncSession = Depends(get_db)) -> dict:
    """Email and notification preferences for the trusted notification service."""
    _require_notification_service(request)
    user = await session.scalar(select(User).where(User.user_id == user_id))
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")
    return {
        "user_id": str(user.user_id),
        "email": user.email,
        "notification_preferences": user.notification_preferences or {},
        "is_active": user.is_active,
        "is_banned": user.is_banned,
    }


@router.get("/moderators")
async def list_moderators(request: Request, session: AsyncSession = Depends(get_db)) -> dict:
    """Stable UUIDs of active moderators for the trusted notification service."""
    _require_notification_service(request)
    moderators = (await session.scalars(
        select(User.user_id).where(
            User.role == "moderator", User.is_active.is_(True), User.is_banned.is_(False)
        )
    )).all()
    return {"user_ids": [str(user_id) for user_id in moderators]}

