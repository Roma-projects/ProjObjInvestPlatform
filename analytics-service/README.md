# Аналитика и мониторинг

Сервис Analytics собирает метрики приложения для панели модератора, отдаёт текущие оповещения и принимает внутренние webhook-уведомления от Alertmanager. Prometheus, Alertmanager и Analytics общаются внутри сети Docker Compose `backend`; порты Prometheus и Alertmanager не публикуются на хост.

## Кто что делает

| Компонент | Назначение | Где смотреть результат |
|---|---|---|
| `/metrics` каждого сервиса | Счётчики запросов, HTTP-статусы и гистограммы задержек; на Gateway — ограниченные метки маршрутов | Prometheus собирает их по целям из `monitoring/prometheus.yml` |
| Analytics | Запрашивает Prometheus и Alertmanager, проверяет роль модератора, принимает webhook и пишет безопасную сводку в журнал | `http://localhost:8080/analytics.html` для модератора; журналы контейнера `analytics-service` для webhook-событий |
| Prometheus | Периодически собирает метрики, вычисляет правила и хранит временные ряды | Через API Analytics; технические журналы — `docker compose logs prometheus` |
| Alertmanager | Группирует, задерживает и повторяет доставку сработавших правил | Отдаёт активные оповещения внутреннему API Analytics; ошибки доставки — журнал `alertmanager` |

## Как проходят метрики и оповещения

```mermaid
flowchart LR
  A["Сервисы приложения"] -->|"/metrics каждые 15 секунд"| P["Prometheus"]
  R["monitoring/alerts.yml"] -->|"правила и пороги"| P
  P -->|"сработавшие правила"| M["Alertmanager"]
  M -->|"webhook с Bearer-секретом"| W["Analytics: /internal/alerts"]
  W -->|"безопасная сводка события"| L["журнал analytics-service"]
  B["Браузер модератора"] -->|"страница analytics.html"| N["Nginx"]
  N --> G["API Gateway"]
  G -->|"проверенный JWT и служебный токен"| D["Analytics API"]
  D -->|"PromQL: значения и история"| P
  D -->|"GET /api/v2/alerts"| M
  D -->|"метрики и активные алерты"| B
```

### Куда Alertmanager отправляет оповещения

В `monitoring/alertmanager.yml` задан единственный receiver `platform-log`. Это **внутреннее имя получателя**, а не внешний чат или почтовый адрес. Receiver отправляет HTTP POST на `http://analytics-service:8000/internal/alerts`, добавляя Bearer-токен из Docker-секрета `alertmanager_webhook_token`. Analytics сверяет токен с файлом `/run/secrets/alertmanager_webhook_token`, затем пишет в журнал только имя оповещения, уровень серьёзности, сервис и состояние.

Email, Telegram, Slack и другие внешние каналы сейчас **не настроены**. Webhook не сохраняется в отдельную БД и сам по себе не создаёт карточку. Панель модератора получает актуальные оповещения отдельным запросом `GET /api/v1/analytics/alerts` к Alertmanager API. Поэтому карточки отражают текущие активные события, а журнал Analytics — факт доставки webhook, в том числе разрешённые события (`send_resolved: true`).

Маршрут Alertmanager задаёт `group_wait: 30s`, `group_interval: 5m`, `repeat_interval: 4h`, `send_resolved: true`; уведомления группируются по `alertname` и `service`. Первое уведомление может задержаться до 30 секунд; повтор для продолжающегося срабатывания отправляется с интервалом 4 часа.

### Где отображаются алерты

- **В интерфейсе:** страница `frontend/analytics.html`, блок «Предупреждения». Там видны только алерты со статусом `active`; показываются название, краткое описание, время начала и число активных событий. Критические события выделены цветом. resolved-события из списка исчезают.
- **В журнале webhook:** `docker compose logs -f analytics-service`; тут видны безопасные поля каждого доставленного события, включая resolved.
- **Ошибки доставки и группировки:** `docker compose logs -f alertmanager analytics-service`.
- **Prometheus и Alertmanager UI:** порты не опубликованы, прямого доступа с хоста/из браузера нет. Пользуйтесь панелью приложения, API через Gateway и журналами контейнеров.

## Устройство страницы Analytics

Страница `frontend/analytics.html` доступна через пункт «Аналитика» в навигации модератора. Поведение находится в `frontend/js/app.js`, стили — в `frontend/css/analytics.css`.

```text
┌──────────────────────────────────────────────────────────────────────┐
│ Навигация модератора                 АНАЛИТИКА        [Обновить]     │
│ Каталог                              Обновлено: время                │
│ Избранное                                                             │
│ Очередь модерации                  ┌────────────┐ ┌────────────┐      │
│ Чёрный список                      │ Запросы/сек│ │ Ошибки 5xx │ ...  │
│ Аналитика                          └────────────┘ └────────────┘      │
│ Профиль                                                               │
│                                    Запросы к API за последний час     │
│                                    ─── график временного ряда ───     │
│                                    Предупреждения    [счётчик]        │
│                                    ● Название / описание / время      │
└──────────────────────────────────────────────────────────────────────┘
```

1. Боковая панель ведёт в каталог, избранное модератора, очередь проверки, чёрный список, аналитику и профиль. На узком экране сетка адаптируется.
2. Кнопка **«Обновить»** повторно загружает данные; автоматического периодического обновления нет.
3. Четыре карточки показывают скорость запросов, скорость ответов 5xx, p95 задержки API и p95 времени загрузки страниц.
4. Линейный график показывает скорость запросов за последний час.
5. Блок **«Предупреждения»** показывает число активных алертов и карточки с названием, кратким описанием, уровнем важности и временем начала. Критические события выделены цветовым индикатором.
6. При отсутствии активных событий отображается пустое состояние. При недоступности backend панель показывает ошибку загрузки; для диагностики проверяйте логи контейнеров.

## Маршруты и доступ

| Метод и маршрут Analytics | Назначение | Доступ |
|---|---|---|
| `GET /health` | Проверка работоспособности | Внутренний healthcheck |
| `GET /metrics` | Метрики самого сервиса | Внутренний scrape Prometheus |
| `GET /api/v1/analytics/dashboard` | Текущие показатели и история | Только Gateway и роль `moderator` |
| `GET /api/v1/analytics/alerts` | Текущий список Alertmanager | Только Gateway и роль `moderator` |
| `GET /api/v1/analytics/history/services/{service}?days=7` | Сохранённые снимки одного сервиса из ClickHouse (имя проверяется по whitelist, `days` 1–365) | Только Gateway и роль `moderator` |
| `GET /api/v1/analytics/history/business?days=30` | Сохранённые счётчики пользователей и объявлений и дневные посещения страниц | Только Gateway и роль `moderator` |
| `POST /api/v1/analytics/client-navigation` | Ограниченные времена навигации браузера | Gateway; пользовательская сессия не требуется |
| `POST /internal/alerts` | Webhook Alertmanager | Только правильный Bearer-секрет |

Внешние запросы к панели идут через Nginx и Gateway; прямые маршруты Prometheus и Alertmanager через Gateway не публикуются.

## Хранение и эксплуатация

Prometheus хранит данные не дольше 15 дней и ограничивает TSDB параметром `PROMETHEUS_RETENTION_SIZE` (по умолчанию `10GB`). Это не жёсткий лимит всего Docker volume: WAL, head block и служебные данные требуют дополнительного места. Оставляйте запас дискового пространства.

- Цели сбора: [`../monitoring/prometheus.yml`](../monitoring/prometheus.yml).
- Правила оповещения: [`../monitoring/alerts.yml`](../monitoring/alerts.yml).
- Маршрут и получатель Alertmanager: [`../monitoring/alertmanager.yml`](../monitoring/alertmanager.yml).
- Состояние контейнеров: `docker compose ps prometheus alertmanager analytics-service`.
- События и диагностика: `docker compose logs -f alertmanager analytics-service`.
- После изменения `PROMETHEUS_RETENTION_SIZE`: `docker compose up -d prometheus`.

Prometheus и Alertmanager используют volumes `prometheus_data` и `alertmanager_data`. Обычный перезапуск сервисов не должен удалять эти volumes.

### История в ClickHouse

Prometheus хранит ряды 15 дней, поэтому для истории за больший период Analytics сохраняет снимки в ClickHouse (`clickhouse`, образ `clickhouse/clickhouse-server:26.11-alpine`, БД `analytics`):

- `service_metric_snapshots` — по каждому сервису: RPS, доля 5xx, p95 в миллисекундах (NULL, если данных нет), признак `up`;
- `page_visit_snapshots` — число визитов по страницам;
- `business_snapshots` — счётчики пользователей, новых за окно, объявлений по статусам и число авторов.

Сборщик (`app/collector.py`) делает снимок каждые `ANALYTICS_SNAPSHOT_INTERVAL_SECONDS` (по умолчанию 300 с). Источники читаются независимо: если Prometheus или внутренний API auth/listing недоступен, остальные снимки всё равно пишутся, а в журнале остаётся только тип ошибки. Если ClickHouse недоступен, API продолжает работать, а сборщик повторяет попытку на следующем интервале. Таблицы создаются при первом снимке (`CREATE TABLE IF NOT EXISTS`), срок хранения — 365 дней.

Учётные записи ClickHouse разделены, пароли берутся из root `.env` (`CLICKHOUSE_ADMIN_PASSWORD`, `CLICKHOUSE_WRITER_PASSWORD`, `CLICKHOUSE_READER_PASSWORD`; генератор `scripts/generate-local-secrets.ps1` создаёт их, если значения отсутствуют):

- `analytics_writer` — `INSERT` и `CREATE TABLE` только в `analytics`; используется сборщиком;
- `analytics_reader` — `SELECT` только в `analytics`; используется API истории;
- `default` — администратор, только для первичной настройки через `docker/clickhouse/init/01-users.sh`.

Учётки создаются скриптом при первом запуске пустого тома `clickhouse_data`. Если пароль поменяли, пересоздайте том (`docker compose down` с удалением `clickhouse_data`) — существующие пользователи скрипт не перезаписывает.

Проверено на живом стеке: писатель создаёт таблицы и вставляет строки; читатель читает, но получает `ACCESS_DENIED` на `INSERT` и `CREATE TABLE`; ни один из пользователей не читает `system.users`. Тесты (`tests/test_snapshots_and_history.py`) проверяют форму строк относительно DDL, отсутствие персональных полей, проверку whitelist сервиса и параметризацию SQL.