/**
 * Блок «Система»: сводка Prometheus (запросы, 5xx, p95 задержки, загрузка страниц) и активные
 * предупреждения Alertmanager. Контракт не меняется: /api/analytics/dashboard и /api/analytics/alerts.
 */
import { fetchAlerts, fetchPrometheusDashboard, isAbortError, signalFor } from '../api.js';
import { renderTimeSeries } from '../charts/line.js';
import { formatNumber, renderEmpty, renderError, renderSkeleton } from '../charts/common.js';

function instantValue(rows, digits = 1) {
  const total = (rows || []).reduce((sum, row) => sum + Number(row.value?.[1] || 0), 0);
  return Number.isFinite(total) ? total.toFixed(digits) : '—';
}

function metricCard(label, value, unit) {
  const card = document.createElement('article');
  card.className = 'analytics__metric';
  const name = document.createElement('p');
  name.className = 'analytics__metric-label';
  name.textContent = label;
  const number = document.createElement('strong');
  number.className = 'analytics__metric-value';
  number.textContent = value;
  const suffix = document.createElement('span');
  suffix.className = 'analytics__metric-unit';
  suffix.textContent = unit;
  number.append(suffix);
  card.append(name, number);
  return card;
}

function renderAlerts(container, counter, items) {
  const active = (items || []).filter((item) => item.state === 'active');
  if (counter) counter.textContent = String(active.length);
  if (!active.length) {
    renderEmpty(container, 'Активных предупреждений нет.');
    return;
  }
  container.replaceChildren(...active.map((item) => {
    const card = document.createElement('article');
    card.className = `analytics__alert${item.severity === 'critical' ? ' analytics__alert--critical' : ''}`;
    const dot = document.createElement('span');
    dot.className = 'analytics__alert-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('div');
    const title = document.createElement('p');
    title.className = 'analytics__alert-title';
    title.textContent = item.name;
    const summary = document.createElement('p');
    summary.className = 'analytics__alert-summary';
    summary.textContent = item.summary || 'Требуется проверка состояния сервиса.';
    text.append(title, summary);
    const time = document.createElement('time');
    time.className = 'analytics__alert-time';
    const parsed = Date.parse(item.started_at || '');
    time.textContent = Number.isFinite(parsed) ? new Date(parsed).toLocaleString('ru-RU') : '';
    card.append(dot, text, time);
    return card;
  }));
}

export async function loadSystem(root) {
  const metrics = root.querySelector('[data-system-metrics]');
  const chart = root.querySelector('[data-system-chart]');
  const alerts = root.querySelector('[data-system-alerts]');
  const counter = root.querySelector('[data-system-alert-count]');
  const updated = root.querySelector('[data-system-updated]');
  if (!metrics) return;
  if (!metrics.childElementCount) renderSkeleton(metrics);
  try {
    const [dashboard, alertResult] = await Promise.all([
      fetchPrometheusDashboard(signalFor('system-dashboard')),
      fetchAlerts(signalFor('system-alerts')),
    ]);
    metrics.replaceChildren(
      metricCard('Запросы к API', instantValue(dashboard.request_rate), 'запр./сек'),
      metricCard('Ошибки сервера', instantValue(dashboard.error_rate, 3), '5xx/сек'),
      metricCard('Задержка p95', instantValue(dashboard.latency_p95, 2), 'сек'),
      metricCard('Загрузка страниц p95', instantValue(dashboard.client_navigation_p95, 2), 'сек'),
    );
    const history = dashboard.request_rate_history?.result?.[0]?.values || [];
    renderTimeSeries(chart, {
      timestamps: history.map(([ts]) => Number(ts)),
      bucketHours: 1 / 60,
      series: [{ label: 'Запросов/с (вся система)', values: history.map(([, v]) => Number(v)), color: '#194ca0' }],
      yLabel: 'запр./с',
    });
    renderAlerts(alerts, counter, alertResult.items);
    if (updated) updated.textContent = `Обновлено: ${new Date().toLocaleTimeString('ru-RU')}`;
  } catch (error) {
    if (isAbortError(error)) return;
    renderError(metrics, `Не удалось загрузить аналитику: ${error.message}`);
    if (updated) updated.textContent = 'Источник метрик пока недоступен.';
  }
}
