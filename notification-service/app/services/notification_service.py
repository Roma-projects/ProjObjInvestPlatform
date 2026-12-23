"""Хранит уведомления в отдельной MongoDB и отправляет их онлайн-пользователям."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
import secrets
from typing import Any
from pymongo.errors import DuplicateKeyError
from uuid import uuid4

from motor.motor_asyncio import AsyncIOMotorClient
from starlette.websockets import WebSocket

from app.auth_client import AuthClient, AuthClientError
from app.config import get_settings
from app.email_notifier import EmailDeliveryError, EmailNotifier, render_notification_email

logger = logging.getLogger(__name__)
settings = get_settings()

# События, по которым пользователь может получать письма (важные, не спам).
EMAIL_CONTENT = {
    "listing.creation.completed": ("Объявление опубликовано", "Поздравляем! Ваше объявление прошло проверку и опубликовано в каталоге."),
    "listing.rejected": ("Объявление отклонено", "Ваше объявление не прошло проверку. Проверьте данные и отправьте объявление повторно."),
    "listing.removed": ("Объявление снято с публикации", "Ваше объявление снято с публикации и больше не отображается в каталоге."),
    "moderation.listing.removed": ("Объявление снято с публикации", "Ваше объявление снято с публикации модератором."),
    "auth.security_event": ("Событие безопасности аккаунта", "В вашем аккаунте зафиксировано действие, связанное с безопасностью. Если это были не вы, смените пароль."),
}


class NotificationService:
    """Сохраняет in-app уведомления и держит активные WebSocket-соединения."""

    def __init__(self) -> None:
        self.client = AsyncIOMotorClient(settings.mongodb_url)
        database = self.client.get_default_database()
        self.collection = database["notifications"]
        self.blocked_users_collection = database["blocked_users"]
        self.websocket_tickets_collection = database["websocket_tickets"]
        self.email_sent_collection = database["email_sent"]
        self.email_notifier = EmailNotifier(self.email_sent_collection)
        self.auth_client = AuthClient()
        self.connections: dict[str, set[WebSocket]] = {}
        self.blocked_users: set[str] = set()

    async def connect(self) -> None:
        await self.collection.create_index([("user_id", 1), ("created_at", -1)])
        await self.collection.create_index("event_id", unique=True, sparse=True)
        await self.websocket_tickets_collection.create_index("expires_at", expireAfterSeconds=0)
        # Дедупликация писем по event_id и автоочистка старых записей.
        await self.email_sent_collection.create_index("created_at", expireAfterSeconds=30 * 86400)

    async def close(self) -> None:
        await self.auth_client.close()
        self.client.close()

    async def add_connection(self, user_id: str, socket: WebSocket) -> bool:
        if user_id in self.blocked_users or await self.blocked_users_collection.find_one({"_id": user_id}):
            self.blocked_users.add(user_id)
            await socket.close(code=4403, reason="Account is blocked")
            return False
        if len(self.connections.get(user_id, ())) >= 5:
            await socket.close(code=4429, reason="Too many connections")
            return False
        # The WebSocket route accepts only after validating its one-use ticket.
        self.connections.setdefault(user_id, set()).add(socket)
        pending = await self.collection.find({"user_id": user_id, "is_read": False}).sort("created_at", -1).limit(100).to_list(100)
        for row in reversed(pending):
            await socket.send_json({
                "event_id": row.get("event_id"),
                "type": row["type"], "payload": row["payload"],
                "created_at": row["created_at"].isoformat(), "is_read": False,
            })
        return True

    async def block_user(self, user_id: str) -> None:
        self.blocked_users.add(user_id)
        await self.blocked_users_collection.update_one({"_id": user_id}, {"$set": {"blocked": True}}, upsert=True)
        for socket in tuple(self.connections.pop(user_id, ())):
            try:
                await socket.close(code=4403, reason="Account is blocked")
            except Exception:
                logger.debug("WebSocket for blocked user was already closed: user=%s", user_id)

    async def unblock_user(self, user_id: str) -> None:
        self.blocked_users.discard(user_id)
        await self.blocked_users_collection.delete_one({"_id": user_id})

    async def list_notifications(self, user_id: str, limit: int = 50) -> list[dict[str, Any]]:
        rows = await self.collection.find(
            {"user_id": user_id},
            {"_id": 0, "event_id": 1, "type": 1, "payload": 1, "created_at": 1, "is_read": 1},
        ).sort("created_at", -1).limit(limit).to_list(limit)
        return [
            {
                "event_id": row.get("event_id"),
                "type": row.get("type", "notification"),
                "payload": row.get("payload", {}),
                "created_at": (
                    row["created_at"].replace(tzinfo=timezone.utc)
                    if row["created_at"].tzinfo is None else row["created_at"]
                ).isoformat(),
                "is_read": bool(row.get("is_read", False)),
            }
            for row in rows
        ]

    async def issue_websocket_ticket(self, user_id: str) -> str:
        ticket = secrets.token_urlsafe(32)
        now = datetime.now(timezone.utc)
        await self.websocket_tickets_collection.insert_one({
            "_id": ticket,
            "user_id": user_id,
            "expires_at": now + timedelta(seconds=30),
        })
        return ticket

    async def consume_websocket_ticket(self, ticket: str) -> str | None:
        if not ticket or len(ticket) > 128:
            return None
        row = await self.websocket_tickets_collection.find_one_and_delete({
            "_id": ticket,
            "expires_at": {"$gt": datetime.now(timezone.utc)},
        })
        return str(row["user_id"]) if row else None

    def remove_connection(self, user_id: str, socket: WebSocket) -> None:
        sockets = self.connections.get(user_id)
        if sockets:
            sockets.discard(socket)
            if not sockets:
                self.connections.pop(user_id, None)

    async def send(self, event: dict[str, Any]) -> None:
        """Persist one event, then push the same safe notification over WebSocket."""
        user_id = event.get("user_id") or event.get("receiver_id")
        if not user_id:
            logger.info("Dropping notification without recipient: event=%s", event.get("event"))
            return
        notice_type = event.get("event") or event.get("event_type") or "notification"
        payload = {
            "listing_id": event.get("listing_id"),
            "message_id": event.get("message_id"),
            "sender_id": event.get("sender_id"),
            "status": event.get("status"),
            "reason": event.get("user_safe_reason"),
        }
        notice = {
            "event_id": event.get("event_id") or str(uuid4()),
            "type": notice_type,
            "payload": payload,
            "created_at": datetime.now(timezone.utc),
            "is_read": False,
        }
        should_push = True
        if notice["event_id"]:
            try:
                result = await self.collection.update_one(
                    {"event_id": notice["event_id"]},
                    {"$setOnInsert": {**notice, "user_id": str(user_id)}},
                    upsert=True,
                )
            except DuplicateKeyError:
                should_push = False
            else:
                should_push = result.upserted_id is not None
        else:
            await self.collection.insert_one({**notice, "user_id": str(user_id)})
        if not should_push:
            return
        for socket in tuple(self.connections.get(str(user_id), ())):
            try:
                await socket.send_json({
                    "event_id": notice["event_id"],
                    "type": notice_type, "payload": payload,
                    "created_at": notice["created_at"].isoformat(), "is_read": False,
                })
            except Exception:
                self.remove_connection(str(user_id), socket)
        self._schedule_email(notice, str(user_id))

    def _schedule_email(self, notice: dict[str, Any], user_id: str) -> None:
        """Отправляет письмо в фоне, чтобы не блокировать доставку in-app уведомления."""
        if notice["type"] not in EMAIL_CONTENT:
            return
        asyncio.create_task(self._deliver_email(notice, user_id))

    async def _deliver_email(self, notice: dict[str, Any], user_id: str) -> None:
        """Доставляет письмо с дедупликацией; при сбое уведомляет модераторов."""
        if not self.email_notifier.configured:
            # SMTP не настроен — это конфигурация, а не сбой; пропускаем молча.
            return
        try:
            target = await self.auth_client.notification_target(user_id)
            if target is None or target.get("is_banned") or not target.get("is_active"):
                return
            email = target.get("email")
            preferences = target.get("notification_preferences") or {}
            # Email-рассылка отключена по умолчанию: шлём только при явном opt-in (email: true).
            if not email or preferences.get("email") is not True:
                return
            title, body = EMAIL_CONTENT[notice["type"]]
            reason = (notice.get("payload") or {}).get("reason")
            if reason and notice["type"] in {"listing.rejected", "listing.removed", "moderation.listing.removed"}:
                body = reason
            subject, text, html = render_notification_email(notice["type"], title, body)
            await self.email_notifier.send(
                event_id=notice["event_id"],
                recipient=email,
                subject=subject,
                text=text,
                html=html,
            )
        except EmailDeliveryError as exc:
            logger.error("Email delivery failed: code=%s location=%s detail=%s", exc.code, exc.location, exc.detail)
            await self.notify_moderators_error(exc.code, exc.location, exc.detail)
        except AuthClientError as exc:
            logger.error("Auth resolution failed: code=%s location=%s detail=%s", exc.code, exc.location, exc.detail)
            await self.notify_moderators_error(exc.code, exc.location, exc.detail)
        except Exception as exc:  # noqa: BLE001 — фоновой задаче нельзя падать без следа
            logger.exception("Unexpected email delivery error")
            await self.notify_moderators_error("EMAIL_UNEXPECTED_ERROR", "notification-service.email_delivery", str(exc)[:300])

    async def notify_moderators_error(self, code: str, location: str, detail: str) -> None:
        """Сообщает всем активным модераторам о неисправности обычным in-app уведомлением."""
        try:
            moderators = await self.auth_client.moderators()
        except AuthClientError:
            logger.exception("Could not resolve moderators for error notification code=%s", code)
            return
        if not moderators:
            return
        for moderator_id in moderators:
            await self.send({
                "event": "platform.error",
                "event_id": str(uuid4()),
                "user_id": moderator_id,
                "user_safe_reason": f"Код ошибки: {code}\nМесто: {location}\nПодробности: {detail}",
            })


notification_service = NotificationService()
