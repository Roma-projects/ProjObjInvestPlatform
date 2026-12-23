/**
 * Блок «Сервисы»: сетка мини-карточек (small multiples) — у каждого сервиса свой RPS-ряд,
 * доля 5xx, p95 и состояние up. Клик открывает детализацию: график и последние логи.
 */
import { fetchServices, fetchServiceLogs, isAbortError, signalFor } from '../api.js';
import { renderTimeSeries } from '../charts/line.js';
import { formatNumber, renderEmpty, renderError, renderSkeleton, renderTable } from '../charts/common.js';

const STATE = { selected: null, data: null };
const SVG_NS = 'http://www.w3.org/2000/svg';

function statBlock(label, value) {
  const wrap = document.createElement('div');
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.textContent = value;
  wrap.append(dt, dd);
  return wrap;
}

function card(row, onSelect) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `analytics__service-card${row.up ? '' : ' analytics__service-card--down'}`;
  button.dataset.service = row.service;
  button.setAttribute('aria-pressed', String(STATE.selected === row.service));

  const head = document.createElement('div');
  head.className = 'analytics__service-head';
  const name = document.createElement('strong');
  name.textContent = row.service;
  const state = document.createElement('span');
  state.className = `analytics__state ${row.up ? 'analytics__state--up' : 'analytics__state--down'}`;
  state.textContent = row.up ? 'работает' : 'недоступен';
  head.append(name, state);

  const stats = document.createElement('dl');
  stats.className = 'analytics__service-stats';
  stats.append(
    statBlock('запр./с', formatNumber(row.requests_per_second)),
    statBlock('5xx, %', formatNumber(row.error_rate_percent)),
    statBlock('p95, мс', row.p95_ms === null ? '—' : formatNumber(row.p95_ms)),
  );

  const spark = document.createElement('div');
  spark.className = 'analytics__sparkline';
  spark.setAttribute('aria-hidden', 'true');
  button.append(head, stats, spark);
  button.addEventListener('click', () => onSelect(row.service));
  return { element: button, spark };
}

function renderSparkline(container, points) {
  if (!points.length) {
    container.textContent = 'нет данных';
    return;
  }
  const values = points.map((point) => point.value);
  const max = Math.max(...values, 0.01);
  const width = 200;
  const height = 40;
  const coords = values.map((value, index) => {
    const x = (index / Math.max(1, values.length - 1)) * width;
    const y = height - 2 - (value / max) * (height - 6);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('preserveAspectRatio', 'none');
  const line = document.createElementNS(SVG_NS, 'polyline');
  line.setAttribute('points', coords);
  line.setAttribute('class', 'analytics__chart-line');
  line.setAttribute('fill', 'none');
  svg.append(line);
  container.replaceChildren(svg);
}


async function openDetail(root, service) {
  STATE.selected = service;
  const detail = root.querySelector('[data-services-detail]');
  if (!detail) return;
  detail.hidden = false;
  detail.querySelector('[data-detail-title]').textContent = `Сервис: ${service}`;

  const row = STATE.data?.services?.find((item) => item.service === service);
  const series = row?.rps_series || [];
  renderTimeSeries(detail.querySelector('[data-services-chart]'), {
    timestamps: series.map((point) => point.at),
    series: [{ label: 'Запросов/с', values: series.map((point) => point.value), color: '#194ca0' }],
    bucketHours: 1 / 60,
    yLabel: 'запр./с',
  });

  const logsBox = detail.querySelector('[data-detail-logs]');
  renderSkeleton(logsBox);
  try {
    const result = await fetchServiceLogs(service, 100, signalFor(`logs:${service}`));
    const lines = result.lines || [];
    if (!result.container_found) {
      renderEmpty(logsBox, 'Контейнер сервиса не найден или не запущен.');
    } else if (!lines.length) {
      renderEmpty(logsBox, 'Логов за последний период нет.');
    } else {
      renderTable(logsBox, ['Время', 'Поток', 'Сообщение'], lines.map((line) => [line.at || '—', line.stream, line.message]));
    }
  } catch (error) {
    if (isAbortError(error)) return;
    renderError(logsBox, `Логи недоступны: ${error.message}`);
  }
}

export async function loadServices(root) {
  const grid = root.querySelector('[data-services-grid]');
  const updated = root.querySelector('[data-services-updated]');
  if (!grid) return;
  if (!grid.childElementCount) renderSkeleton(grid);
  try {
    const data = await fetchServices(signalFor('services'));
    STATE.data = data;
    const cards = data.services.map((row) => card(row, (service) => openDetail(root, service)));
    grid.replaceChildren(...cards.map((item) => item.element));
    cards.forEach((item, index) => renderSparkline(item.spark, data.services[index].rps_series || []));
    if (updated) updated.textContent = `Обновлено: ${new Date().toLocaleTimeString('ru-RU')}`;
  } catch (error) {
    if (isAbortError(error)) return;
    renderError(grid, `Не удалось загрузить сервисы: ${error.message}`);
    if (updated) updated.textContent = 'Источник метрик сервисов временно недоступен.';
  }
}

export function bindServicesDetail(root) {
  const close = root.querySelector('[data-detail-close]');
  if (close && close.dataset.bound !== 'true') {
    close.dataset.bound = 'true';
    close.addEventListener('click', () => {
      STATE.selected = null;
      root.querySelector('[data-services-detail]').hidden = true;
    });
  }
}
