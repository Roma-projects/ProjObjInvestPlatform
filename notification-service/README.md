# Notification Service

Сохраняет уведомления в MongoDB и передаёт их внутри сайта через авторизованный WebSocket. Дополнительно отправляет письма по email для важных событий — по умолчанию выключено (opt-in). SMS/push не отправляются.

## Запуск через Docker Compose

```powershell
docker compose up --build -d notification-service
docker compose logs -f notification-service
```

WebSocket доступен снаружи через Nginx по `/ws/notifications`; HTTP-порт контейнера не публикуется. Браузер запрашивает короткоживущий одноразовый ticket через авторизованный API Gateway и передаёт его первым WebSocket-сообщением, поэтому в URL сокета нет ни access JWT, ни ticket. До проверки ticket сервер не отправляет данные и закрывает неавторизованное соединение через 5 секунд. Nginx отключает access log для WebSocket.

Compose публикует сайт по HTTP для локальной разработки. HTTP и `ws://` не шифруют трафик. Для внешнего доступа разместите перед Nginx TLS-терминатор с действительным сертификатом и открывайте сайт только по HTTPS: клиент автоматически выберет `wss://`. Один лишь WebSocket handshake не заменяет TLS.

## Зависимости и локальный запуск

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r notification-service\requirements.txt
cd notification-service
python -m uvicorn app.main:app --reload --port 8000
```

Нужны отдельные MongoDB (`MONGODB_URL`) и RabbitMQ (`RABBITMQ_URL`) credentials, а также `GATEWAY_SHARED_SECRET`, выделенный только Notification. Через Gateway сервис получает проверенный user ID; прямые запросы без внутреннего секрета и идентификатора отклоняются.

Notification хранит активные blacklist UUID в собственной MongoDB, закрывает уже открытые WebSocket-соединения по `moderation.user.blacklisted` и отклоняет новые соединения заблокированного пользователя. Событие `moderation.user.unblocked` снимает ограничение на WebSocket.

## Email-рассылка

Отправляет письма по важным событиям (`listing.creation.completed`, `listing.rejected`, `listing.removed`, `moderation.listing.removed`, `auth.security_event`). Требует SMTP-настройки (`SMTP_HOST`, `SMTP_FROM_ADDRESS` и при необходимости `SMTP_USER`/`SMTP_PASSWORD`), общие с Auth-сервисом; без них рассылка молча пропускается.

### Включение по умолчанию выключено

Пользователь получает письма только при явном согласии: настройка `notification_preferences.email` должна быть `true` (переключатель «Получать письма о важных событиях» в профиле). Для новых пользователей по умолчанию `email: false`; существующие пользователи без этого ключа также не получают письма.

### Гарантии и ограничения доставки

- **Идемпотентность.** Письмо отправляется ровно один раз на каждый `event_id` — дедупликация в коллекции `email_sent` (уникальный `_id`), TTL-очистка 30 дней.
- **Повторы.** До 3 попыток с экспоненциальной задержкой при временных ошибках SMTP.
- **Таймауты.** Каждая SMTP-отправка ограничена 20 секундами (плюс внешний `wait_for`), обращение к Auth — 5 секундами, чтобы медленная/упавшая зависимость не блокировала доставку in-app уведомлений.
- **Доставка — at-most-once.** Письмо шлётся фоновой задачей уже после сохранения in-app уведомления и подтверждения RabbitMQ-сообщения. Если сервис перезапустится ровно между сохранением уведомления и отправкой письма, письмо может не уйти (повтор из очереди не гарантирован). Для at-least-once доставки нужен отдельный персистентный outbox писем — в текущей реализации не предусмотрен.
- **Сбои.** При исчерпании повторов или сбое обращения к Auth всем активным модераторам уходит in-app уведомление `platform.error` с кодом и местом ошибки (`EMAIL_SEND_FAILED`, `AUTH_RESOLVE_FAILED`, …).

### Внутренние зависимости

Для получения почты, настроек и списка модераторов Notification обращается к Auth по внутренним маршрутам `/internal/auth/users/{id}/notification-target` и `/internal/auth/moderators` с заголовком `X-Notification-Token` (секрет `NOTIFICATION_SERVICE_SHARED_SECRET`). Ответы кешируются на 300 секунд.
