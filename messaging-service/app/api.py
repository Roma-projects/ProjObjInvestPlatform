"""Tinode REST authentication bridge and Gateway-protected client helpers."""

import base64
import hashlib
import hmac
import json
import logging
import re
from uuid import UUID

import httpx
import aio_pika
from fastapi import APIRouter, HTTPException, Request, status
from fastapi.responses import JSONResponse

from app.config import get_settings
from app.store import bind_tinode_uid, tinode_uid_for

settings = get_settings()
router = APIRouter(prefix="/messages", tags=["messaging"])
tinode_router = APIRouter(prefix="/tinode-auth", tags=["tinode-auth"])
logger = logging.getLogger(__name__)


def _p2p_topic_participants(topic_name: str) -> set[str] | None:
    """Decode Tinode's canonical 16-byte P2P topic into its two UIDs."""
    if not topic_name.startswith("p2p"):
        return None
    encoded = topic_name[3:]
    try:
        raw = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
    except (ValueError, TypeError):
        return None
    if len(raw) != 16:
        return None
    return {
        "usr" + base64.urlsafe_b64encode(raw[offset:offset + 8]).decode("ascii").rstrip("=")
        for offset in (0, 8)
    }


def _owner(request: Request) -> str:
    """Reads the trusted user UUID header which Gateway derived from the signed JWT."""
    supplied = request.headers.get("X-Gateway-Token", "")
    if not hmac.compare_digest(supplied, settings.gateway_shared_secret):
        raise HTTPException(status_code=403, detail="API Gateway required")
    try:
        return str(UUID(request.headers["X-Authenticated-User-ID"]))
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=401, detail="Authenticated user is required") from exc


async def _current_profile(token: str) -> dict:
    try:
        async with httpx.AsyncClient(timeout=5) as client:
            response = await client.get(
                f"{settings.auth_url.rstrip('/')}/auth/me",
                headers={"Authorization": f"Bearer {token}"},
            )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=503, detail="Identity service is unavailable") from exc
    if response.status_code != 200:
        raise HTTPException(status_code=401, detail="The application session has expired")
    return response.json()


def _bearer(request: Request) -> str:
    supplied = request.headers.get("X-Gateway-Token", "")
    if not hmac.compare_digest(supplied, settings.gateway_shared_secret):
        raise HTTPException(status_code=403, detail="API Gateway required")
    authorization = request.headers.get("Authorization", "")
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise HTTPException(status_code=401, detail="Authenticated session is required")
    return token


async def _identity_for_jwt_secret(body: dict) -> tuple[dict, UUID, str | None]:
    token = _auth_token(body)
    profile = await _current_profile(token)
    user_id = UUID(str(profile["user_id"]))
    return profile, user_id, await tinode_uid_for(user_id)


@router.get("/tinode-config")
async def tinode_config(request: Request) -> dict:
    owner = UUID(_owner(request))
    return {"api_key": settings.tinode_api_key, "tinode_uid": await tinode_uid_for(owner)}


@router.get("/identity/{user_id}")
async def resolve_identity(user_id: UUID, request: Request) -> dict:
    owner = UUID(_owner(request))
    if user_id == owner:
        raise HTTPException(status_code=422, detail="Cannot open a conversation with yourself")
    tinode_uid = await tinode_uid_for(user_id)
    if not tinode_uid:
        raise HTTPException(status_code=409, detail="The other user has not activated messaging yet")
    profile = await _lookup_profile(request, user_id)
    return {"user_id": str(user_id), "tinode_uid": tinode_uid, **profile}


async def _lookup_profile(request: Request, user_id: UUID) -> dict:
    gateway_secret = request.headers.get("X-Gateway-Token", "")
    if not hmac.compare_digest(gateway_secret, settings.gateway_shared_secret):
        raise HTTPException(status_code=403, detail="API Gateway required")
    try:
        async with httpx.AsyncClient(timeout=5) as client:
            response = await client.get(
                f"{settings.auth_internal_url.rstrip('/')}/internal/auth/users/{user_id}",
                headers={"X-Moderation-Token": settings.auth_moderation_secret},
            )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=503, detail="Identity service is unavailable") from exc
    if response.status_code != 200:
        raise HTTPException(status_code=503, detail="Identity lookup is unavailable")
    profile = response.json()
    role = profile.get("role")
    return {
        "first_name": profile.get("first_name"),
        "last_name": profile.get("last_name"),
        # Аватар отдаётся как путь /public/avatars/*; клиент использует его для
        # фото собеседника в списке диалогов и в шапке переписки.
        "avatar": profile.get("avatar"),
        # Роль берётся только из доверенного internal-ответа auth-service; клиент её не задаёт.
        "role": role if role in {"user", "moderator"} else "user",
    }


@router.get("/identity/by-tinode/{tinode_uid}")
async def resolve_tinode_identity(tinode_uid: str, request: Request) -> dict:
    _owner(request)
    from app.store import user_id_for_tinode_uid

    user_id = await user_id_for_tinode_uid(tinode_uid)
    if not user_id:
        raise HTTPException(status_code=404, detail="Tinode identity is not linked")
    profile = await _lookup_profile(request, user_id)
    return {"user_id": str(user_id), "tinode_uid": tinode_uid, **profile}


@router.post("/conversations", status_code=status.HTTP_201_CREATED)
async def get_or_create_conversation(request: Request, body: dict) -> dict:
    owner = UUID(_owner(request))
    try:
        participant_id = UUID(str(body["participant_id"]))
    except (KeyError, ValueError) as exc:
        raise HTTPException(status_code=422, detail="participant_id must be a UUID") from exc
    if owner == participant_id:
        raise HTTPException(status_code=422, detail="Cannot open a conversation with yourself")
    return {"id": str(participant_id), "participant_id": str(participant_id)}


@router.post("/notifications", status_code=status.HTTP_202_ACCEPTED)
async def notify_new_message(request: Request, body: dict) -> dict:
    """Publish a notification for a confirmed Tinode message to its verified peer."""
    owner = UUID(_owner(request))
    try:
        recipient_id = UUID(str(body["recipient_id"]))
        message_id = str(body["message_id"])
    except (KeyError, ValueError, TypeError) as exc:
        raise HTTPException(status_code=422, detail="recipient_id and message_id are required") from exc
    if recipient_id == owner:
        raise HTTPException(status_code=422, detail="Cannot send a message notification to yourself")
    if not message_id or len(message_id) > 128:
        raise HTTPException(status_code=422, detail="Invalid message_id")

    # Never trust a client-supplied recipient alone: prove both identities are
    # linked to distinct Tinode users before issuing a notification.
    from app.store import user_id_for_tinode_uid

    owner_uid = await tinode_uid_for(owner)
    recipient_uid = await tinode_uid_for(recipient_id)
    if not owner_uid or not recipient_uid:
        raise HTTPException(status_code=409, detail="Both chat participants must have active Tinode identities")
    if await user_id_for_tinode_uid(owner_uid) != owner or await user_id_for_tinode_uid(recipient_uid) != recipient_id:
        raise HTTPException(status_code=409, detail="Tinode identity mapping is inconsistent")

    topic_name, separator, sequence = message_id.rpartition(":")
    participants = _p2p_topic_participants(topic_name)
    if (not separator or not sequence.isdigit() or int(sequence) <= 0
            or (participants != {owner_uid, recipient_uid}
                and topic_name not in {owner_uid, recipient_uid})):
        raise HTTPException(status_code=422, detail="Message does not belong to this participant pair")

    event_id = hashlib.sha256(f"{owner}:{message_id}".encode()).hexdigest()
    notice = {
        "event": "message.new",
        "event_id": event_id,
        "message_id": message_id,
        "user_id": str(recipient_id),
        "sender_id": str(owner),
    }
    exchange = request.app.state.messaging_exchange
    try:
        await exchange.publish(
            aio_pika.Message(
                json.dumps(notice).encode(),
                content_type="application/json",
                delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
                message_id=event_id,
            ),
            routing_key="message.new",
            mandatory=True,
        )
    except Exception as exc:
        logger.exception("Failed to publish recipient notification for confirmed message")
        raise HTTPException(status_code=503, detail="Message notification could not be queued") from exc
    return {"queued": True}


def _auth_token(body: dict) -> str:
    try:
        encoded = body["secret"]
        raw = base64.b64decode(encoded, validate=True)
        token = raw.decode("utf-8")
    except (KeyError, ValueError, UnicodeDecodeError, TypeError) as exc:
        raise HTTPException(status_code=401, detail="Invalid application access token") from exc
    if not token or len(token) > 8192:
        raise HTTPException(status_code=401, detail="Invalid application access token")
    return token


def _tinode_uid(record: object) -> str:
    """Normalize the UID returned by Tinode's REST auth callback."""
    if not isinstance(record, dict):
        raise HTTPException(status_code=422, detail="Tinode returned an invalid account record")
    supplied = record.get("uid")
    if not isinstance(supplied, str):
        raise HTTPException(status_code=422, detail="Tinode returned an invalid user ID")
    uid = supplied if supplied.startswith("usr") else f"usr{supplied}"
    if not re.fullmatch(r"usr[A-Za-z0-9_-]{11}", uid):
        raise HTTPException(status_code=422, detail="Tinode returned an invalid user ID")
    return uid


@tinode_router.post("/{bridge_secret}/{endpoint}")
async def tinode_auth(endpoint: str, bridge_secret: str, request: Request) -> JSONResponse:
    if not hmac.compare_digest(bridge_secret, settings.tinode_auth_bridge_secret):
        raise HTTPException(status_code=404, detail="Not found")
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Expected JSON object")

    if endpoint == "rtagns":
        return JSONResponse({"strarr": ["email"]})
    if endpoint in {"upd", "del", "gen"}:
        return JSONResponse({"err": "unsupported"})
    if endpoint not in {"auth", "link", "add", "checkunique"}:
        return JSONResponse({"err": "unsupported"})

    try:
        profile, user_id, existing_uid = await _identity_for_jwt_secret(body)
    except HTTPException as exc:
        error_code = "failed" if exc.status_code in {401, 403} else "internal"
        return JSONResponse({"err": error_code})

    if endpoint == "checkunique":
        return JSONResponse({"boolval": not bool(existing_uid)})

    if endpoint == "link":
        tinode_uid = _tinode_uid(body.get("rec"))
        try:
            await bind_tinode_uid(user_id, tinode_uid)
        except ValueError as exc:
            logger.warning("Rejected conflicting Tinode identity link for user %s", user_id)
            raise HTTPException(status_code=409, detail="Identity link conflict") from exc
        return JSONResponse({})

    if endpoint == "add":
        if existing_uid:
            return JSONResponse({"err": "duplicate value"})
        tinode_uid = _tinode_uid(body.get("rec"))
        try:
            await bind_tinode_uid(user_id, tinode_uid)
        except ValueError as exc:
            logger.warning("Rejected conflicting Tinode identity add for user %s", user_id)
            raise HTTPException(status_code=409, detail="Identity link conflict") from exc
        return JSONResponse({"rec": {"uid": tinode_uid.removeprefix("usr"), "authlvl": "auth", "state": "ok"}})

    public = {
        "fn": " ".join(filter(None, (profile.get("first_name"), profile.get("last_name")))) or profile.get("email", "Пользователь"),
        "photo": profile.get("avatar"),
    }
    if existing_uid:
        return JSONResponse({"rec": {"uid": existing_uid.removeprefix("usr"), "authlvl": "auth", "state": "ok"}})
    return JSONResponse({
        "rec": {"authlvl": "auth", "state": "ok"},
        "newacc": {"auth": "JRWP", "anon": "N", "public": public},
    })


