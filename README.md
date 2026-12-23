# Платформа купли-продажи готового бизнеса

Микросервисная платформа для размещения и поиска объявлений о продаже готового бизнеса.

## Возможности

- Лоты с фото, характеристиками и координатами на карте
- Поиск с фильтрами и автокомплитом
- Заявки и встроенный мессенджер (REST API и WebSocket-уведомления)
- Оценка аренды и инвестиционный скоринг (ML + эвристики)
- JWT auth (access 15 мин / refresh 7 дней), личные кабинеты

## Архитектура и потоки данных

Это Docker Compose-приложение из браузерного frontend, reverse proxy, API Gateway, предметных сервисов, event broker и отдельных хранилищ. Большинство контейнеров слушают порт `8000` **только внутри** сети Compose. Порты backend-сервисов, PostgreSQL, Redis, RabbitMQ AMQP и Tinode не публикуются на хост.

| Компонент | Роль и входной трафик | Состояние / зависимости |
|---|---|---|
| Frontend | Многостраничный HTML/CSS/JS клиент; загружается Nginx | Статические файлы в образе |
| Nginx (`8080`) | Единственная общая HTTP-точка входа; `/api/*` → Gateway, `/ws/notifications` → Notification, `/tinode/*` → Tinode по проверяемому внутреннему TLS; раздаёт публичные файлы read-only | Член сетей `edge` и `backend`; public uploads и аватары смонтированы read-only |
| API Gateway (`8000`) | Проверяет RS256 access JWT, роли/блокировки, rate limits; проксирует в Auth, Listing, Search, Moderation, Analytics, Notification, Messaging; публикует `message.send` | Redis ACL user `gateway`; RabbitMQ; публичный JWT-ключ и отдельные downstream service tokens |
| Auth (`8000`) | Регистрация, вход, сессии, профиль, подтверждение email и аватары; подписывает JWT | `auth_db` / роль `auth_app`; Redis ACL `auth`; RabbitMQ; только здесь JWT private key |
| Listing (`8000`) | Черновики/объявления, загрузки, outbox и внутренние document endpoint для Moderation | `listing_db` / `listing_app`; RabbitMQ; `public_uploads`, `private_uploads` |
| Moderation (`8000`) | Очередь проверок, решения и blacklist; получает закрытый документ внутренним вызовом Listing | `moderation_db` / `moderation_app`; RabbitMQ; только внутренний снимок объявления и ссылки на закрытые документы |
| Search + Catalog (`8000`) | Публичный каталог, фильтры, карта и подсказки; принимает только одобренную проекцию | MongoDB `search_catalog` / `search_app`; Redis ACL `search`; RabbitMQ; `public_uploads` read-only |
| Analytic Scripts (`8000`) | Независимый расчёт финансовых показателей и проверок согласованности | MongoDB `analytic_scripts_db` / `analytic_scripts_app`; RabbitMQ |
| Analytic AI (`8000`) | Автоматический анализ риска, документов и фото; интеграция с AI-провайдером настраивается отдельно | `analytic_ai_db` / `analytic_ai_app`; Redis ACL `analytic_ai`; RabbitMQ; `public_uploads` read-only |
| Parsers (`8000`) | Фоновая обработка запросов проверки реестров | MongoDB `parsers_db` / `parsers_app`; RabbitMQ; `parsers_storage` |
| Messaging (`8000`) | Принимает сообщения из `messaging.in`, координирует работу клиента с Tinode | `messaging_db` / `messaging_app` в PostgreSQL; внутренние Auth/Gateway endpoints; отдельные Tinode credentials |
| Tinode (`6060`, HTTPS внутри) | Хранит и обслуживает диалоги, сообщения и медиа; Nginx проверяет внутренний сертификат | `tinode_db` / `tinode_app` в PostgreSQL; `messaging_uploads`; внутренний TLS |
| Notification (`8000`) | Хранит in-app уведомления; выдаёт авторизованный WebSocket через короткоживущий одноразовый ticket | MongoDB `notification_db` / `notification_app`; RabbitMQ; WebSocket наружу только через Nginx |
| Analytics (`8000`) | Метрики Prometheus и активные оповещения Alertmanager; дашборд доступен только модераторам, сбор навигации — через Gateway; сохраняет исторические снимки в ClickHouse | Prometheus и Alertmanager доступны только внутри `backend`; TSDB ограничена временем и объёмом хранения; снимки в ClickHouse хранятся 365 дней; webhook события пишет в журнал Analytics |
| ClickHouse (`8123`, внутренний) | Хранит исторические снимки аналитики (сервисы, посещения страниц, счётчики пользователей и объявлений) | `clickhouse_data`; учётки писателя и читателя разделены, см. [analytics-service/README.md](analytics-service/README.md) |
| Prometheus (`9090`, внутренний) | Сбор `/metrics`, запросы дашборда и вычисление правил оповещения | `prometheus_data`; по умолчанию хранение до 15 дней и `10GB` TSDB; порт не публикуется на хост |
| Alertmanager (`9093`, внутренний) | Группировка и доставка событий во внутренний webhook Analytics; внешние каналы не настроены | `alertmanager_data`, токен webhook в `alertmanager_secrets`; порт не публикуется на хост |
| PostgreSQL 15 | Реляционные данные Auth, Listing, Moderation, Analytic AI, Messaging и Tinode | Отдельная БД и непривилегированная роль на сервис; TLS включён на сервере; именованный volume `postgres_data` |
| MongoDB 7 | Документные данные Search, Analytic Scripts, Parsers и Notification | Включена auth; root используется только bootstrap/администрированием; отдельные app users с `readWrite` на собственную БД; `mongo_data` |
| Redis 7 | Rate-limit, blacklist, кэш, временное состояние | ACL-пользователи с разными паролями и ограниченными key patterns; `redis_data` |
| RabbitMQ 3.12 | Durable topic exchanges/queues, dead-letter queues и асинхронная связь | Логин/пароль из `.env`; AMQP доступен только в backend-сети; Management UI привязан к `127.0.0.1`; `rabbitmq_data` |

Compose определяет две пользовательские сети: `edge` (входной proxy) и `backend` (сервисы и инфраструктура). Само наличие bridge-сети не является per-service firewall: по умолчанию контейнеры backend могут устанавливать соединения друг с другом. MongoDB и RabbitMQ Management доступны только через loopback хоста (`127.0.0.1`), но это всё же host ports. Prometheus и Alertmanager не публикуют порты на хост; Analytics читает их API и принимает защищённый webhook Alertmanager только во внутренней сети Compose. Для Kubernetes production требования к TLS, сетевым политикам, Secret-хранилищу, шифрованию persistent volumes и pod security приведены в [`SECURITY_DEPLOYMENT.md`](SECURITY_DEPLOYMENT.md).

### Основной сценарий объявления

1. Браузер обращается к Nginx. Nginx отдаёт frontend и проксирует API в Gateway; Gateway проверяет токен, отбрасывает переданные клиентом identity headers и добавляет отдельный внутренний service token для целевого сервиса.
2. Listing сохраняет объявление и исходящие события в PostgreSQL outbox. `listing.creation.started` в exchange `listings` запускает Analytic Scripts и Analytic AI параллельно. Listing также может отправить `parsers.request.registry` в exchange `parsers` для проверки реестра.
3. Результаты аналитики (`listing.scripts.analysis.completed`, `listing.ai.analysis.completed`) возвращаются Listing через RabbitMQ. После сбора результатов Listing публикует ограниченный снимок и ссылки на документы по `listing.moderation.requested`.
4. Moderation сохраняет кейс и решение в собственной PostgreSQL БД, публикует результат через outbox. Личные документы остаются в закрытом `private_uploads`: Listing отдаёт их только внутреннему авторизованному запросу Moderation; Gateway и Nginx не проксируют document endpoint.
5. После одобрения Listing публикует `listing.creation.completed` с публичной allow-list проекцией. Search индексирует только эту проекцию в MongoDB. Отклонённая/ожидающая проверку запись в публичный каталог не попадает.
6. События blacklist/unblock обновляют состояние в Auth, Gateway, Search и Notification; уведомления об объявлениях, Auth-событиях и сообщениях обрабатывает Notification. Сообщение, отправленное клиентом, попадает из Gateway в очередь `messaging.in`, обрабатывается Messaging/Tinode, а `message.new` используется для in-app уведомлений.

Для AI-проверок настройте `POLZA_API_KEY` и `POLZA_MODEL` только в `analytic-ai/.env`. При недоступности модели объявление не должно автоматически публиковаться и остаётся на проверке. Инструкции сценариев из venv/Docker находятся в [analytic-ai/README.md](analytic-ai/README.md).

```mermaid
flowchart LR
  subgraph edge["Внешняя граница"]
    Browser["Браузер"] -->|"HTTP / HTTPS через внешний TLS terminator"| Nginx["Nginx :8080"]
    Nginx -->|"статические файлы"| Frontend["Frontend"]
    Nginx -->|"/api/*"| Gateway["API Gateway :8000"]
    Nginx -->|"/ws/notifications"| Notification["Notification :8000"]
    Nginx -->|"/tinode/* HTTPS, verify"| Tinode["Tinode :6060"]
    Nginx -.->|"read-only"| PublicFiles[("public_uploads")]
    Nginx -.->|"read-only"| Avatars[("auth_avatars")]
  end

  subgraph app["Backend services — Compose backend network"]
    Gateway -->|"service token"| Auth["Auth"]
    Gateway -->|"service token"| Listing["Listing"]
    Gateway -->|"service token"| Moderation["Moderation"]
    Gateway -->|"service token"| Search["Search + Catalog"]
    Gateway -->|"service token"| Messaging["Messaging"]
    Gateway -->|"service token"| Notification
    Gateway -->|"moderator-only dashboard"| Analytics["Analytics"]
    Gateway -->|"message.send"| MQ[("RabbitMQ")]
    MQ -->|"messaging.in"| Messaging
    Messaging -->|"API / client integration"| Tinode

    Listing -->|"listing.creation.started"| MQ
    MQ -->|"parallel analysis"| Scripts["Analytic Scripts"]
    MQ -->|"parallel analysis"| AI["Analytic AI"]
    Listing -->|"parsers.request.registry"| MQ
    MQ -->|"parsers.tasks"| Parsers["Parsers"]
    Parsers -->|"registry result / reply queue"| MQ
    Scripts -->|"listing.scripts.analysis.completed"| MQ
    AI -->|"listing.ai.analysis.completed"| MQ
    MQ -->|"analysis results"| Listing
    Listing -->|"listing.moderation.requested"| MQ
    MQ -->|"moderation.inbox"| Moderation
    Moderation -->|"approval / rejection"| MQ
    MQ -->|"decision"| Listing
    Listing -->|"approved public projection: listing.creation.completed"| MQ
    MQ -->|"approved listing only"| Search
    Moderation -->|"blacklist events"| MQ
    MQ -->|"block state"| Auth
    MQ -->|"block state"| Gateway
    MQ -->|"remove public cards"| Search
    MQ -->|"notification.events"| Notification
    MQ -->|"message.new / auth.security_event"| Notification
  end

  subgraph monitoring["Внутренний мониторинг"]
    Prometheus["Сбор метрик и правила"] -->|"сработавшие правила"| Alertmanager["Группировка и доставка"]
  end
  Analytics -->|"снимки раз в 5 мин: писатель"| ClickHouse[("ClickHouse: история")]
  Analytics -->|"чтение истории: читатель"| ClickHouse
  Analytics -->|"PromQL и GET активных оповещений"| Prometheus
  Analytics -->|"GET текущего списка"| Alertmanager
  Alertmanager -->|"Bearer webhook: имя, уровень, сервис, состояние"| Analytics

  subgraph stores["Isolated data stores / named volumes"]
    PG[("PostgreSQL 15")]
    Mongo[("MongoDB 7, auth enabled")]
    Redis[("Redis 7 ACL")]
    ListingFiles[("private_uploads")]
    ParserFiles[("parsers_storage")]
    TinodeFiles[("messaging_uploads")]
    MQFiles[("rabbitmq_data")]
    TLS[("postgres_tls / tinode_tls")]
  end
  Auth -->|"auth_db / auth_app"| PG
  Listing -->|"listing_db / listing_app"| PG
  Moderation -->|"moderation_db / moderation_app"| PG
  AI -->|"analytic_ai_db / analytic_ai_app"| PG
  Messaging -->|"messaging_db / messaging_app"| PG
  Tinode -->|"tinode_db / tinode_app"| PG
  Search -->|"search_catalog / search_app"| Mongo
  Scripts -->|"analytic_scripts_db / analytic_scripts_app"| Mongo
  Parsers -->|"parsers_db / parsers_app"| Mongo
  Notification -->|"notification_db / notification_app"| Mongo
  Gateway -->|"gateway ACL"| Redis
  Auth -->|"auth ACL"| Redis
  Search -->|"search ACL"| Redis
  AI -->|"analytic_ai ACL"| Redis
  Listing -->|"private docs"| ListingFiles
  Listing -->|"public images"| PublicFiles
  Tinode --> TinodeFiles
  Parsers --> ParserFiles
  MQ --> MQFiles
  PG -. "server TLS" .-> TLS
  Tinode -. "verified internal TLS" .-> TLS
```

Схема описывает основные рабочие потоки; сервисы также имеют health endpoints и собственные очереди повторной обработки/dead-letter. Подробности RabbitMQ exchanges и гарантий outbox см. в разделе [RabbitMQ topology](#rabbitmq-topology).

### Маршрут оповещения

```mermaid
sequenceDiagram
  participant P as Prometheus
  participant A as Alertmanager
  participant N as Analytics webhook
  participant L as Журнал analytics-service
  participant B as Браузер модератора
  participant G as API Gateway
  participant D as Analytics API
  P->>A: Условие из alerts.yml сработало
  Note over A: Группировка; первая отправка ожидает до 30 секунд
  A->>N: POST /internal/alerts, Bearer из Docker secret
  N->>N: Сверка токена; разрешённые поля ограничены
  N->>L: Запись имени, серьёзности, сервиса и состояния
  B->>G: Открыть analytics.html / обновить панель
  G->>D: Запрос с проверенным JWT и служебным токеном
  D->>A: GET /api/v2/alerts
  A-->>D: Текущий список активных оповещений
  D-->>B: Карточки активных событий
```

**Куда реально поступает оповещение:** настроенный receiver `platform-log` отправляет webhook на `Analytics /internal/alerts`. Analytics пишет краткую сводку в журнал контейнера; дальнейшая внешняя доставка в email, Telegram, Slack и подобные системы не настроена. Независимо от webhook, панель модератора получает актуальный список активных событий прямым запросом Analytics к Alertmanager API. Поэтому карточки панели отражают текущие активные оповещения, а журнал Analytics содержит факт webhook-доставки, в том числе разрешённые события (`send_resolved: true`). Подробности — в [документации Analytics](analytics-service/README.md).

### Устройство страницы Analytics

Страница `frontend/analytics.html` доступна через пункт «Аналитика» в навигации модератора. На ней расположены: кнопка «Обновить» и время последней загрузки; четыре карточки (скорость запросов, 5xx-ошибки, p95 задержки API и p95 загрузки страниц); график запросов за последний час; блок активных предупреждений со счётчиком и карточками «название — краткое описание — время начала». Критические оповещения выделяются цветовым индикатором. На мобильных ширинах карточки перестраиваются в более узкую сетку. Кнопка обновляет данные вручную; периодического автообновления нет. Пустое состояние показывает, что активных предупреждений нет; недоступность backend отображается как ошибка загрузки.

## Быстрый старт (Docker Compose)

### 1. Настройте окружение

```powershell
Copy-Item .env.example .env
Copy-Item auth-service/.env.example auth-service/.env
Copy-Item listing-service/.env.example listing-service/.env
Copy-Item moderation-service/.env.example moderation-service/.env
Copy-Item messaging-service/.env.example messaging-service/.env
Copy-Item notification-service/.env.example notification-service/.env
Copy-Item search-service/.env.example search-service/.env
Copy-Item parsers/.env.example parsers/.env
Copy-Item analytic-scripts/.env.example analytic-scripts/.env
Copy-Item analytic-ai/.env.example analytic-ai/.env
```

Сгенерируйте случайные локальные ключи, не перезаписывая уже заданные значения:

```powershell
pwsh -ExecutionPolicy Bypass -File scripts/generate-local-secrets.ps1
```

Скрипт заполняет только отсутствующие секреты и шаблонные значения в корневом `.env`; повторный запуск сохраняет все непустые секреты. Он также создаёт пару RSA-3072 для JWT: приватный ключ передаётся только Auth, а Gateway получает только публичный ключ для проверки RS256. `.env` и вложенные `.env` исключены из Git. Compose задаёт отдельные Gateway secrets, PostgreSQL роли, Redis ACL и MongoDB пользователей для сервисов. API-ключ AI оставьте только в `analytic-ai/.env`. Секреты не копируются в Docker images.

Для намеренной ротации сгенерированных ключей используйте `-Rotate` только в согласованное окно обслуживания: смена паролей баз/Redis/RabbitMQ требует обновления учётных данных в самих хранилищах, иначе сервисы потеряют подключение. Скрипт меняет локальный `.env`, но не выполняет ротацию в запущенных хранилищах.

Для подтверждения email заполните SMTP-поля в корневом `.env` (Compose передаёт их в Auth):

- Для личного Gmail включите двухэтапную проверку аккаунта Google, создайте [пароль приложения](https://support.google.com/accounts/answer/185833) и укажите адрес Gmail в `SMTP_USER` и `SMTP_FROM_ADDRESS`. Используйте `SMTP_HOST=smtp.gmail.com`, порт `587`, `SMTP_START_TLS=true`; в `SMTP_PASSWORD` укажите пароль приложения без пробелов, а не пароль входа в Google. Это удобный вариант для разработки и небольшого MVP; Google ограничивает отправку (обычный лимит Gmail — до 500 писем в сутки), поэтому это не безлимитная почта. Актуальные параметры сервера есть в [справке Gmail по SMTP](https://support.google.com/mail/answer/7104828?hl=en).
- Для Brevo используйте `SMTP_HOST=smtp-relay.brevo.com`, порт `587`, `SMTP_START_TLS=true`, SMTP login из раздела SMTP и SMTP key в `SMTP_PASSWORD`. `SMTP_FROM_ADDRESS` должен быть проверенным отправителем; для домена потребуется настроить аутентификацию. Следуйте [инструкции Brevo SMTP](https://help.brevo.com/hc/en-us/articles/7924908994450-Send-transactional-emails-using-Brevo-SMTP); бесплатный план ограничен [300 отправками в день](https://help.brevo.com/hc/en-us/articles/208580669-FAQs-What-are-the-limits-of-the-Free-plan).

Не коммитьте `.env` и SMTP-ключи. Auth уже использует асинхронную SMTP-библиотеку `aiosmtplib`, шаблон письма, повторы при временных ошибках и Redis-защиту от повторной отправки; дополнительно действует лимит 1 письмо в минуту и не более 5 в час на адрес.

### 2. Запустите платформу

```powershell
docker compose up --build -d
docker compose ps
```

Откройте `http://localhost:8080`. API доступен через `/api/`; например, Auth — `/api/auth/register`, каталог — `/api/catalog`. Страница метрик и активных предупреждений модератора — `http://localhost:8080/analytics.html`; она требует учётную запись с ролью модератора. Alertmanager посылает webhook внутрь Analytics, который пишет сводку в журнал; активные карточки страница получает отдельно по API. Внешние каналы оповещения не настроены. Prometheus и Alertmanager не имеют host-портов: диагностика — `docker compose logs -f prometheus alertmanager analytics-service`. RabbitMQ Management UI доступен на `http://localhost:15672` только с Docker-хоста (Compose привязывает порт к `127.0.0.1`). MongoDB также публикует loopback-порт для локальной разработки; PostgreSQL, Redis, AMQP и backend API портов на хост не публикуют.

Prometheus хранит данные не дольше 15 дней и ограничивает размер TSDB значением `PROMETHEUS_RETENTION_SIZE` (по умолчанию `10GB`; задаётся в корневом `.env`). Ограничение размера относится к блокам TSDB и **не является жёстким лимитом размера всего Docker volume**: WAL, head block и служебные данные требуют дополнительного дискового места. Подбирайте лимит ниже доступного объёма диска и наблюдайте за свободным местом; для изменения примените `docker compose up -d prometheus`.

### Полный сброс данных и пересоздание защищённого окружения

Для чистого развёртывания после обновления security-конфигурации используйте процедуру из раздела [Fresh local deployment / destructive reset](SECURITY_DEPLOYMENT.md#fresh-local-deployment--destructive-reset). Она удалит **все** данные и файлы в именованных volumes этого Compose-проекта, включая пользователей, объявления, переписки, каталоги, очереди и загруженные документы; затем пересоберёт локальные образы без кэша и создаст БД/пользователей заново. Не запускайте `docker volume prune` или глобальную очистку Docker — она может удалить volumes других проектов.

Обычный перезапуск без потери данных: `docker compose down` (без `--volumes`), затем `docker compose up --build -d`.

Перед Kubernetes production-развёртыванием прочитайте [`SECURITY_DEPLOYMENT.md`](SECURITY_DEPLOYMENT.md): внешний TLS terminator сам по себе не шифрует соединения до Pod и между сервисами, MongoDB на старом volume нужно перевести на authentication до включения `--auth`.

Остановить контейнеры без удаления данных:

```bash
docker compose down
```

Данные PostgreSQL, MongoDB, Redis, RabbitMQ и загруженные файлы сохраняются в именованных Docker volumes. Для локальной разработки без Docker можно использовать инструкции виртуального окружения ниже, после запуска необходимых внешних служб и применения миграций через `make migrate`.

### Публичные и конфиденциальные файлы

Файлы объявлений загружаются через API Gateway в Listing. Публичные изображения сохраняются в `public_uploads` и доступны через Nginx по `/public/uploads/`; Listing имеет к ним доступ на запись, Nginx — только на чтение. Документы продавца сохраняются в `private_uploads`, который не подключён к Nginx. Moderation хранит только ссылки на закрытые документы и запрашивает файл через внутренний Listing endpoint с отдельным сервисным секретом. Браузер обращается к защищённому маршруту Moderation через Gateway; Listing не публикует документы во внешнем каталоге или через Nginx.

### Карта и геокодирование

Search геокодирует только публичный адрес объявления при публикации, хранит полученную точку в своём публичном индексе и отдаёт маркеры каталогу через `POST /api/catalog/map`. Каталог и карточка объявления используют Leaflet и OpenStreetMap; документы продавца не попадают в геокодер. Search соблюдает общий лимит Nominatim через Redis и кэширует ответы. Публичный Nominatim подходит для умеренного трафика: перед production настройте `NOMINATIM_USER_AGENT` в `search-service/.env`; для большого регулярного потока установите свой экземпляр Nominatim или переключите provider endpoint. Смотрите [политику использования Nominatim](https://operations.osmfoundation.org/policies/nominatim/) и [политику OSM-тайлов](https://operations.osmfoundation.org/policies/tiles/).

### Остановка и логи

```bash
docker compose logs -f api-gateway auth-service listing-service
```

## RabbitMQ topology

- Exchange `listings` (topic) → `analytic.scripts`, `analytic.ai`, `listing.results`, `moderation.inbox`, `search_catalog.index`, Auth/Gateway/Listing blacklist consumers
- Exchange `messaging` (topic) → `messaging.in` (gateway responds `202 Accepted` after publish)
- Exchange `auth` (topic) → security events for Notification
- Legacy exchange `listings_events` remains for the original property-listing API
- Exchange `messages_events` (topic) → `notifications_queue`
- Queues declare dead-letter queues; Listing also writes events to a PostgreSQL outbox and retries delivery.
- Moderation хранит решения и блокировки в `moderation_db` и публикует их через свой PostgreSQL outbox. `moderation.user.blacklisted` снимает все объявления продавца с Search, блокирует его сессии в Auth и запрещает новые публикации; `moderation.user.unblocked` разрешает вход, но старые объявления остаются снятыми до повторной отправки и проверки.

Сервисы сами объявляют exchanges/queues при старте (если брокер доступен). Без RabbitMQ/Redis сервисы стартуют с warning и продолжают работать (graceful degrade).

## Безопасность

- JWT RS256 (приватный ключ только в Auth), access 15 мин, refresh 7 дней
- bcrypt 12 rounds
- CORS: `http://localhost:3000`
- Валидация входа через Pydantic v2

## Инструкции по отдельным сервисам

В каждом каталоге сервиса есть собственный README: там указаны назначение, зависимости, настройки и команды запуска через Docker Compose или локальное виртуальное окружение.

| Сервис | Инструкция |
|---|---|
| Nginx и Frontend edge | [nginx/README.md](nginx/README.md) |
| Frontend | [frontend/README.md](frontend/README.md) |
| API Gateway | [api-gateway/README.md](api-gateway/README.md) |
| Auth | [auth-service/README.md](auth-service/README.md) |
| Listing | [listing-service/README.md](listing-service/README.md) |
| Moderation | [moderation-service/README.md](moderation-service/README.md) |
| Search + Catalog | [search-service/README.md](search-service/README.md) |
| Analytic Scripts | [analytic-scripts/README.md](analytic-scripts/README.md) |
| Analytic AI | [analytic-ai/README.md](analytic-ai/README.md) |
| Parsers | [parsers/README.md](parsers/README.md) |
| Messaging | [messaging-service/README.md](messaging-service/README.md) |
| Notification | [notification-service/README.md](notification-service/README.md) |
| Analytics и мониторинг | [analytics-service/README.md](analytics-service/README.md) |
| Analytics и мониторинг | [analytics-service/README.md](analytics-service/README.md) |

## Структура

```
real-estate-aggregator/
├── docker-compose.yml         # запуск сервисов и инфраструктуры
├── shared/                    # общий Python-пакет
├── api-gateway/
├── auth-service/
├── listing-service/
├── moderation-service/
├── search-service/
├── analytic-scripts/
├── analytic-ai/
├── parsers/
├── messaging-service/
├── notification-service/
├── analytics-service/          # защищённый dashboard Prometheus / Alertmanager
├── monitoring/                 # scrape targets, alert rules и Alertmanager config
├── frontend/                  # многостраничный HTML/CSS/JS-клиент и API-обёртки
└── nginx/                     # внешний HTTP edge
```

## Стек

Python 3.11+, FastAPI, SQLAlchemy 2.0 async, asyncpg, Alembic, aio-pika, Redis, Pydantic v2.

## Виртуальное окружение и зависимости

Выполните команды из корневой папки проекта. Создайте окружение, активируйте его и установите все зависимости из общего `requirements.txt`.

### Windows (PowerShell)

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
```

### Linux / macOS

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
```

### VS Code / Pylance

Для корневой папки репозитория путь к `.venv` и `shared/` настроен в `.vscode/settings.json`; для случая, когда открыта только папка `analytics-service`, добавлены отдельные настройки в `analytics-service/.vscode/settings.json`. Выберите интерпретатор текущего репозитория командой **Python: Select Interpreter**: `.venv/Scripts/python.exe` в Windows или `.venv/bin/python` в Linux/macOS. Общий пакет уже ставится командой `python -m pip install -r requirements.txt`; если его нет в выбранном окружении, установите из корня проекта `python -m pip install -e ./shared`. Проверьте именно выбранным Python: `python -c "import sys, shared.observability; print(sys.executable); print(shared.observability.__file__)"`. После смены интерпретатора выполните **Python: Restart Language Server**. Не используйте venv от соседнего проекта.

Чтобы выйти из виртуального окружения, выполните `deactivate`.


### Отдельные машины

По умолчанию Compose адресует зависимости по Docker DNS (`rabbitmq`, `postgres`, `mongo`, `redis`). При размещении сервисов на отдельных машинах задайте соответствующие `*_URL_DOCKER` в корневом `.env` на адреса, доступные по сети, настройте firewall/TLS и передайте сервису его секреты через переменные окружения или secret store. Не используйте `localhost` для удалённой базы или RabbitMQ: внутри контейнера это сам контейнер. Общий пакет `shared/` используется Auth, Listing и Messaging и входит в их Docker images при сборке из корня этого репозитория; для независимой сборки сервиса его нужно публиковать как отдельный пакет либо включать в сборочный контекст.
