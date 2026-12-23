/**
 * Общие утилиты графиков аналитики: SVG-хелперы без innerHTML, форматирование чисел и дат,
 * «красивая» верхняя граница оси (целые подписи для счётчиков) и пустое/ошибочное состояние.
 */

export const SVG_NS = 'http://www.w3.org/2000/svg';

export function svgEl(tag, attributes = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  Object.entries(attributes).forEach(([key, value]) => node.setAttribute(key, String(value)));
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Верхняя граница оси Y: 4 интервала, шаг — целое число (1, 2, 5, 10, 20, 50 …). */
export function niceMax(value) {
  if (!Number.isFinite(value) || value <= 0) return 4;
  const rawStep = Math.ceil(value / 4);
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const step = [1, 2, 5, 10].map((factor) => factor * magnitude).find((candidate) => candidate >= rawStep) || magnitude * 10;
  return step * 4;
}

/** Русские подписи статусов и типов. Неизвестный ключ выводится как есть. */
export const LABELS = {
  approved: 'Одобрено',
  auto_approved: 'Одобрено автоматически',
  rejected: 'Отклонено',
  removed: 'Снято с каталога',
  blocked: 'Заблокировано',
  published: 'Опубликовано',
  draft: 'Черновик',
  on_moderation: 'На модерации',
  processing: 'Обработка',
  withdrawn: 'Снято с публикации',
  unknown: 'Не указано',
  cafe: 'Кафе',
  shop: 'Магазин',
  service: 'Услуги',
  'catalog.html': 'Каталог',
  'analytics.html': 'Аналитика',
  'index.html': 'Главная',
  'listing.html': 'Карточка объявления',
  'favorites.html': 'Избранное',
  'messages.html': 'Сообщения',
  'moderator-messages.html': 'Сообщения модератора',
  'moderation-queue.html': 'Очередь на модерацию',
  'moderation-detail.html': 'Карточка модерации',
  'blacklist.html': 'Черный список',
  'profile.html': 'Профиль',
  'moderator-profile.html': 'Профиль модератора',
  'my-listings.html': 'Мои объявления',
  'create-listing.html': 'Создание объявления',
};

export function labelFor(key) {
  return LABELS[key] || key;
}

export function formatNumber(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  if (typeof value === 'string') return value;
  return Number.isInteger(value) ? String(value) : Number(value).toFixed(1);
}

export function formatTimestamp(value, bucketHours = 24) {
  const date = typeof value === 'number' ? new Date(value * 1000) : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  if (bucketHours < 24) {
    return date.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

/** Состояние, когда данных нет: текст вместо пустого контейнера. */
export function renderEmpty(container, text) {
  const note = document.createElement('p');
  note.className = 'analytics__empty';
  note.textContent = text;
  container.replaceChildren(note);
}

export function renderError(container, text) {
  const note = document.createElement('p');
  note.className = 'analytics__empty analytics__empty--error';
  note.textContent = text;
  container.replaceChildren(note);
}

/** Скелетон на время загрузки, чтобы блок не «прыгал» по высоте. */
export function renderSkeleton(container) {
  const bar = document.createElement('div');
  bar.className = 'analytics__skeleton';
  bar.setAttribute('aria-hidden', 'true');
  container.replaceChildren(bar);
}

/** Таблица-альтернатива графику (доступность): та же информация текстом. */
export function renderTable(container, headers, rows) {
  const table = document.createElement('table');
  table.className = 'analytics__table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  headers.forEach((title) => {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = title;
    headRow.append(th);
  });
  thead.append(headRow);
  const tbody = document.createElement('tbody');
  rows.forEach((cells) => {
    const tr = document.createElement('tr');
    cells.forEach((cell) => {
      const td = document.createElement('td');
      td.textContent = formatNumber(cell);
      tr.append(td);
    });
    tbody.append(tr);
  });
  table.append(thead, tbody);
  container.replaceChildren(table);
}
