/**
 * Горизонтальные столбцы — HTML/CSS (текст не масштабируется и остаётся читаемым),
 * кольцевая диаграмма долей — SVG с крупной подписью итога и легендой с процентами.
 */
import { formatNumber, labelFor, niceMax, renderEmpty, svgEl } from './common.js';

const PALETTE = ['#680a18', '#194ca0', '#b9a7a0', '#8b1830', '#3a6b4f', '#746b67', '#d9b5ac', '#20232a'];

export function renderBars(container, items) {
  if (!items.length) {
    renderEmpty(container, 'Пока нет данных за выбранный период.');
    return;
  }
  const maxValue = niceMax(Math.max(...items.map((item) => item.value)));
  const list = document.createElement('ul');
  list.className = 'analytics__bars';
  items.forEach((item, index) => {
    const row = document.createElement('li');
    row.className = 'analytics__bar-row';
    const label = document.createElement('span');
    label.className = 'analytics__bar-label';
    label.textContent = labelFor(item.label);
    const track = document.createElement('span');
    track.className = 'analytics__bar-track';
    track.setAttribute('role', 'presentation');
    const fill = document.createElement('span');
    fill.className = 'analytics__bar-fill';
    fill.style.width = `${Math.max(2, (item.value / maxValue) * 100).toFixed(1)}%`;
    fill.style.background = PALETTE[index % PALETTE.length];
    track.append(fill);
    const value = document.createElement('span');
    value.className = 'analytics__bar-value';
    value.textContent = formatNumber(item.value);
    row.append(label, track, value);
    list.append(row);
  });
  container.replaceChildren(list);
}

export function renderDonut(container, items) {
  const total = items.reduce((sum, item) => sum + item.value, 0);
  if (!total) {
    renderEmpty(container, 'Пока нет данных для расчёта долей.');
    return;
  }
  const size = 200;
  const radius = 80;
  const stroke = 28;
  const circumference = 2 * Math.PI * radius;
  const svg = svgEl('svg', { viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': 'Диаграмма долей' });
  let offset = 0;
  items.forEach((item, index) => {
    const share = item.value / total;
    const segment = svgEl('circle', {
      cx: size / 2, cy: size / 2, r: radius, fill: 'none',
      stroke: PALETTE[index % PALETTE.length], 'stroke-width': stroke,
      'stroke-dasharray': `${(share * circumference).toFixed(2)} ${circumference.toFixed(2)}`,
      'stroke-dashoffset': (-offset * circumference).toFixed(2),
      transform: `rotate(-90 ${size / 2} ${size / 2})`,
    });
    segment.append(svgEl('title', {}, `${labelFor(item.label)}: ${item.value} (${(share * 100).toFixed(1)}%)`));
    svg.append(segment);
    offset += share;
  });
  svg.append(svgEl('text', { x: size / 2, y: size / 2 - 2, 'text-anchor': 'middle', class: 'analytics__donut-total' }, formatNumber(total)));
  svg.append(svgEl('text', { x: size / 2, y: size / 2 + 18, 'text-anchor': 'middle', class: 'analytics__donut-caption' }, 'всего'));

  const legend = document.createElement('ul');
  legend.className = 'analytics__legend-list';
  items.forEach((item, index) => {
    const li = document.createElement('li');
    const swatch = document.createElement('i');
    swatch.style.background = PALETTE[index % PALETTE.length];
    const text = document.createElement('span');
    text.textContent = `${labelFor(item.label)}: ${formatNumber(item.value)} (${((item.value / total) * 100).toFixed(1)}%)`;
    li.append(swatch, text);
    legend.append(li);
  });
  const wrap = document.createElement('div');
  wrap.className = 'analytics__donut';
  wrap.append(svg, legend);
  container.replaceChildren(wrap);
}
