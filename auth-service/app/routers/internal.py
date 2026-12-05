import hmac
import re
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
        }
        for user in users
    ]

