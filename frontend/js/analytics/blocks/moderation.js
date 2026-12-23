/**
 * Блок «Модерация»: очередь, решения, медиана и p95 времени решения, динамика поступлений
 * и структура решений. Перенесён из app.js без изменения контракта /analytics/summary.
 */
import { fetchModeration, isAbortError, signalFor } from '../api.js';
import { renderTimeSeries } from '../charts/line.js';
import { renderBars } from '../charts/bar.js';
import { formatNumber, renderError, renderSkeleton } from '../charts/common.js';

const STATE = { range: '7d' };

function metricCard(label, value, unit) {
  const card = document.createElement('article');
  card.className = 'analytics__metric';
  const name = document.createElement('p');
  name.className = 'analytics__metric-label';
  name.textContent = label;
  const number = document.createElement('strong');
  number.className = 'analytics__metric-value';
  number.textContent = value === null || value === undefined ? '—' : formatNumber(value);
  const suffix = document.createElement('span');
  suffix.className = 'analytics__metric-unit';
  suffix.textContent = unit;
  number.append(suffix);
  card.append(name, number);
  return card;
}

function renderMetrics(container, data) {
  const minutes = data.decision_time_minutes || {};
  container.replaceChildren(
    metricCard('В очереди сейчас', data.queue_now, 'дел'),
    metricCard('Поступило за период', data.incoming, 'дел'),
    metricCard('Решено за период', data.decided, 'дел'),
    metricCard('Одобрено', data.approval_rate, '%'),
    metricCard('Отклонено / снято', data.rejection_rate, '%'),
    metricCard('Медиана решения', minutes.median, 'мин'),
    metricCard('p95 решения', minutes.p95, 'мин'),
  );
}

export async function loadModeration(root) {
  const metrics = root.querySelector('[data-moderation-metrics]');
  const updated = root.querySelector('[data-moderation-updated]');
  const series = root.querySelector('[data-moderation-series]');
  const breakdown = root.querySelector('[data-moderation-breakdown]');
  if (!metrics) return;
  if (!metrics.childElementCount) renderSkeleton(metrics);
  try {
    const data = await fetchModeration(STATE.range, signalFor('moderation'));
    renderMetrics(metrics, data);
    renderTimeSeries(series, {
      timestamps: data.series.map((bucket) => Math.floor(Date.parse(bucket.at) / 1000)),
      bucketHours: data.bucket_hours,
      series: [
        { label: 'Поступило', values: data.series.map((bucket) => bucket.incoming), color: '#194ca0' },
        { label: 'Решено', values: data.series.map((bucket) => bucket.decided), color: '#680a18' },
      ],
      yLabel: 'дел',
    });
    renderBars(breakdown, Object.entries(data.decision_breakdown).map(([label, value]) => ({ label, value })));
    if (updated) updated.textContent = `Обновлено: ${new Date().toLocaleTimeString('ru-RU')} · период ${STATE.range}`;
  } catch (error) {
    if (isAbortError(error)) return;
    renderError(metrics, `Не удалось загрузить метрики модерации: ${error.message}`);
    if (updated) updated.textContent = 'Источник метрик модерации временно недоступен.';
  }
}

export function setModerationRange(range) {
  STATE.range = ['24h', '7d', '30d'].includes(range) ? range : '7d';
}
