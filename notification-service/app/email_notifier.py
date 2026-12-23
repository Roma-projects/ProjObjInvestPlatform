"""Отправка уведомлений по электронной почте через SMTP.

Гарантии:
- идемпотентность: письмо отправляется ровно один раз на каждый event_id (дедупликация в MongoDB);
- повторные попытки с экспоненциальной задержкой при временных сбоях;
- жёсткий таймаут на каждую отправку, чтобы не зависать надолго;
- понятный код и место ошибки для уведомления модераторам.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from email.message import EmailMessage

import aiosmtplib
from pymongo.errors import DuplicateKeyError

from app.config import get_settings

logger = logging.getLogger(__name__)
settings = get_settings()

EMAIL_RETRIES = 3
EMAIL_TIMEOUT_SECONDS = 20


class EmailDeliveryError(Exception):
    """Ошибка доставки письма с кодом и местом сбоя для диагностики."""

    def __init__(self, code: str, location: str, detail: str) -> None:
        super().__init__(detail)
        self.code = code
        self.location = location
        self.detail = detail


class EmailNotifier:
    """Отправляет письма через SMTP и дедуплицирует их по event_id в MongoDB."""

    def __init__(self, sent_collection) -> None:
        self.sent = sent_collection

    @property
    def configured(self) -> bool:
        return bool(settings.smtp_host and settings.smtp_from_address)

    async def already_sent(self, event_id: str) -> bool:
        return await self.sent.find_one({"_id": event_id}) is not None

    async def mark_sent(self, event_id: str, recipient: str) -> None:
        try:
            await self.sent.insert_one({
                "_id": event_id,
                "recipient": recipient,
                "created_at": datetime.now(timezone.utc),
            })
        except DuplicateKeyError:
            # Конкурентная отправка с тем же event_id — письмо уже ушло.
            return

    async def send(self, *, event_id: str, recipient: str, subject: str, text: str, html: str | None) -> None:
        """Отправить письмо; возвращается сразу, если SMTP не настроен или письмо уже отправлено."""
        if not self.configured:
            raise EmailDeliveryError(
                "SMTP_NOT_CONFIGURED",
                "notification-service.email_notifier",
                "SMTP не настроен (smtp_host или smtp_from_address не заданы)",
            )
        if await self.already_sent(event_id):
            return

        message = EmailMessage()
        message["From"] = settings.smtp_from_address
        message["To"] = recipient
        message["Subject"] = subject
        message.set_content(text)
        if html:
            message.add_alternative(html, subtype="html")

        last_error: Exception | None = None
        for attempt in range(EMAIL_RETRIES):
            try:
                await asyncio.wait_for(
                    aiosmtplib.send(
                        message,
                        hostname=settings.smtp_host,
                        port=settings.smtp_port,
                        username=settings.smtp_user or None,
                        password=settings.smtp_password or None,
                        start_tls=settings.smtp_start_tls and settings.smtp_port != 465,
                        use_tls=settings.smtp_port == 465,
                        timeout=EMAIL_TIMEOUT_SECONDS,
                    ),
                    timeout=EMAIL_TIMEOUT_SECONDS + 10,
                )
                await self.mark_sent(event_id, recipient)
                logger.info("Email sent event_id=%s recipient=%s", event_id, recipient)
                return
            except (asyncio.TimeoutError, Exception) as exc:  # noqa: BLE001 — любая ошибка SMTP
                last_error = exc
                logger.warning("Email attempt %d/%d failed event_id=%s: %s", attempt + 1, EMAIL_RETRIES, event_id, exc)
                if attempt < EMAIL_RETRIES - 1:
                    await asyncio.sleep(2 ** attempt)

        raise EmailDeliveryError(
            "EMAIL_SEND_FAILED",
            "notification-service.email_notifier",
            str(last_error)[:300],
        )


def render_notification_email(notice_type: str, title: str, body: str) -> tuple[str, str, str]:
    """Возвращает (subject, text, html) для письма-уведомления."""
    subject = title or "Уведомление MieroVenture"
    text = f"{body}\n\nС уважением,\nкоманда MieroVenture"
    html = (
        "<div style=\"font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;\">"
        f"<h2 style=\"color:#680A18;margin:0 0 16px;\">{subject}</h2>"
        f"<p style=\"font-size:15px;line-height:1.6;color:#20232A;white-space:pre-line;\">{body}</p>"
        "<hr style=\"border:0;border-top:1px solid #eee;margin:24px 0;\">"
        "<p style=\"font-size:12px;color:#82756e;\">Это автоматическое письмо от MieroVenture.</p>"
        "</div>"
    )
    return subject, text, html
