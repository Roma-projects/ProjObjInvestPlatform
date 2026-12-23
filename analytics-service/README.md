# Analytics service and monitoring

Analytics exposes the moderator dashboard API and accepts privacy-bounded browser navigation timings. It reads Prometheus and Alertmanager over the private Compose `backend` network; neither monitoring service publishes a host port.

## Access

- `GET /api/v1/analytics/dashboard` requires both a valid `X-Gateway-Token` and `X-Authenticated-User-Role: moderator`.
- `GET /api/v1/analytics/alerts` has the same requirements.
- `POST /api/v1/analytics/client-navigation` requires the gateway service token, but not a logged-in user. The request is limited to an allow-list of page names and durations up to 120 seconds.
- `POST /internal/alerts` accepts Alertmanager webhooks only with the bearer token stored in `/run/secrets/alertmanager_webhook_token`.
- `/health` reports service health; `/metrics` is scraped internally by Prometheus.

Use the application page `analytics.html` or the API through the external Gateway. Do not expose the Prometheus or Alertmanager ports to the host or public network.

## Prometheus retention and operations

Compose retains samples for up to 15 days and limits TSDB block storage with `--storage.tsdb.retention.size`. The default is `10GB`; configure `PROMETHEUS_RETENTION_SIZE` in the root `.env` to adjust it for the host. Prometheus size retention is not a hard cap for the entire volume: WAL, head-block and other working data need additional disk space. Leave sufficient free space and monitor the Docker host.

Scrape targets are defined in [`../monitoring/prometheus.yml`](../monitoring/prometheus.yml), alert rules in [`../monitoring/alerts.yml`](../monitoring/alerts.yml), and notification configuration in [`../monitoring/alertmanager.yml`](../monitoring/alertmanager.yml). Inspect service state and logs with:

```powershell
docker compose ps prometheus alertmanager analytics-service
docker compose logs --tail=200 prometheus alertmanager analytics-service
```

After changing `PROMETHEUS_RETENTION_SIZE`, recreate Prometheus so it receives the updated command:

```powershell
docker compose up -d prometheus
```

The persistent data is stored in the `prometheus_data` and `alertmanager_data` named volumes. Back them up according to the deployment's data-retention policy; avoid deleting volumes as part of a routine service restart.