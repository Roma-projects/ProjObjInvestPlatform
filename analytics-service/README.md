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
| `POST /api/v1/analytics/client-navigation` | Ограниченные времена навигации браузера | Gateway; пользовательская сессия не требуется |
| `POST /internal/alerts` | Webhook Alertmanager | Только правильный Bearer-секрет |

Внешние запросы к панели идут через Nginx и Gateway; прямые маршруты Prometheus и Alertmanager через Gateway не публикуются.

## Исправление `reportMissingImports` в VS Code / Pylance

Для корневой папки репозитория путь к `.venv` и `shared/` настроен в `.vscode/settings.json`. Если открыть только `analytics-service`, используются настройки `analytics-service/.vscode/settings.json`: они указывают на корневой `.venv` и каталог `../shared`.

1. Откройте корень репозитория или папку `analytics-service`.
2. Выполните **Python: Select Interpreter** и выберите `.venv/Scripts/python.exe` (Windows) либо `.venv/bin/python` (Linux/macOS) именно этого репозитория. Не выбирайте venv соседнего проекта.
3. Из корня проекта установите зависимости: `python -m pip install -r requirements.txt`. Общий пакет ставится editable-зависимостью `-e ./shared`; если его нет, выполните `python -m pip install -e ./shared`.
4. Проверьте выбранным в VS Code Python:

   ```powershell
   python -c "import sys, shared.observability; print(sys.executable); print(shared.observability.__file__)"
   ```

5. Выполните **Python: Restart Language Server**. Если предупреждение осталось, повторно выберите интерпретатор и перезапустите языковой сервер.

## Хранение и эксплуатация

Prometheus хранит данные не дольше 15 дней и ограничивает TSDB параметром `PROMETHEUS_RETENTION_SIZE` (по умолчанию `10GB`). Это не жёсткий лимит всего Docker volume: WAL, head block и служебные данные требуют дополнительного места. Оставляйте запас дискового пространства.

- Цели сбора: [`../monitoring/prometheus.yml`](../monitoring/prometheus.yml).
- Правила оповещения: [`../monitoring/alerts.yml`](../monitoring/alerts.yml).
- Маршрут и получатель Alertmanager: [`../monitoring/alertmanager.yml`](../monitoring/alertmanager.yml).
- Состояние контейнеров: `docker compose ps prometheus alertmanager analytics-service`.
- События и диагностика: `docker compose logs -f alertmanager analytics-service`.
- После изменения `PROMETHEUS_RETENTION_SIZE`: `docker compose up -d prometheus`.

Prometheus и Alertmanager используют volumes `prometheus_data` и `alertmanager_data`. Обычный перезапуск сервисов не должен удалять эти volumes.