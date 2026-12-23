/**
 * Линейный график временного ряда на uPlot (vendor/uplot). График создаётся ОДИН раз,
 * дальнейшие обновления идут через setData — без пересоздания DOM, поэтому нет вспышек.
 * Если uPlot не загрузился, в блоке показывается понятное состояние ошибки, а не пустой контейнер.
 */
import { formatNumber, formatTimestamp, renderEmpty, renderError } from './common.js';

const instances = new WeakMap();

function ensureUplot() {
  if (typeof window === 'undefined' || typeof window.uPlot !== 'function') {
    throw new Error('График временно недоступен: библиотека не загружена');
  }
  return window.uPlot;
}

/**
 * series: [{ label, values: number[], color }]
 * timestamps: unix-секунды (uPlot работает с ними нативно)
 */
export function renderTimeSeries(container, { timestamps, series, bucketHours = 1, yLabel = '' }) {
  if (!timestamps.length) {
    renderEmpty(container, 'Данные появятся после накопления метрик.');
    return null;
  }
  let uPlot;
  try {
    uPlot = ensureUplot();
  } catch (error) {
    renderError(container, error.message);
    return null;
  }

  const data = [timestamps, ...series.map((item) => item.values)];
  const existing = instances.get(container);
  if (existing && existing.series.length === series.length) {
    // Тот же набор серий: обновляем только данные, DOM не трогаем.
    existing.plot.setData(data);
    existing.series = series;
    return existing.plot;
  }

  container.replaceChildren();
  const width = Math.max(260, container.clientWidth || 640);
  const options = {
    width,
    height: 240,
    // live: подписи значений в легенде обновляются при наведении (без этого «Time: --»).
    legend: { show: true, live: true },
    cursor: { drag: { x: false, y: false } },
    scales: { x: { time: true } },
    axes: [
      {
        stroke: '#746b67',
        grid: { stroke: 'rgba(32,35,42,.08)', width: 1 },
        // Подписи не чаще чем раз в 110 px: иначе даты на коротком ряду налезают друг на друга.
        space: 110,
        values: (_, ticks) => ticks.map((tick) => formatTimestamp(tick, bucketHours)),
      },
      {
        stroke: '#746b67',
        label: yLabel,
        grid: { stroke: 'rgba(32,35,42,.08)', width: 1 },
        values: (_, ticks) => ticks.map((tick) => formatNumber(tick)),
      },
    ],
    series: [
      {},
      ...series.map((item) => ({
        label: item.label,
        stroke: item.color,
        width: 2,
        points: { show: timestamps.length <= 48 },
        value: (_, v) => (v === null || v === undefined ? '—' : formatNumber(v)),
      })),
    ],
  };
  const plot = new uPlot(options, data, container);
  instances.set(container, { plot, series });
  return plot;
}

export function destroyTimeSeries(container) {
  const existing = instances.get(container);
  if (existing) {
    existing.plot.destroy();
    instances.delete(container);
  }
}
