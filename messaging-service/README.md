# Messaging Service

Сервис диалогов и сообщений между пользователями. По ТЗ сообщение от клиента принимает Gateway и отправляет в `messaging.in`; обработчик сохраняет его и публикует событие `message.new` для Notification.

## Запуск через Docker Compose

```powershell
Set-Location C:\path\to\real-estate-aggregator
pwsh -ExecutionPolicy Bypass -File scripts\generate-local-secrets.ps1
docker compose up --build -d messaging-service
docker compose logs -f messaging-service
```

Скрипт заполняет недостающие секреты и ключи в корневом `.env`, включая `MESSAGING_DB_PASSWORD`, `TINODE_DB_PASSWORD`, `MESSAGING_GATEWAY_SECRET`, `TINODE_AUTH_BRIDGE_SECRET`, ключи Tinode и связанный с солью не-root `TINODE_API_KEY`. Повторный запуск без `-Rotate` сохраняет существующие значения. Не добавляйте `.env` в Git и не используйте `-Rotate` для уже развёрнутого хранилища без отдельной согласованной ротации credentials.

Compose передаёт `TINODE_API_KEY` и `MESSAGING_GATEWAY_SECRET` в `messaging-service`, а пароли баз, bridge-secret и ключевой материал Tinode — соответствующим контейнерам. Tinode API key не является root-ключом. Перед первым запуском всего стека выполните генератор из корня репозитория; скрипт создаёт секреты для всего локального Compose-окружения, не только для Messaging.

## Зависимости и локальный запуск

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -e .\shared
python -m pip install -r messaging-service\requirements.txt
cd messaging-service
python -m uvicorn app.main:app --reload --port 8000
```

Настройки включают собственные `MONGODB_URL`, `RABBITMQ_URL` и `GATEWAY_SHARED_SECRET`. Messaging не получает JWT signing key: Gateway подтверждает пользователя и отправляет только проверенный UUID. Для контейнерного запуска сначала поднимите MongoDB с аутентификацией, RabbitMQ и API Gateway.
