/**
 * Блок «Пользователи, объявления, посещения»: KPI-карточки, динамика регистраций и публикаций,
 * доля авторов объявлений от всех пользователей, топ страниц по посещениям.
 * Данные — агрегаты из analytics-service (/api/v1/analytics/business); персональных полей нет.
 */
import { fetchBusiness, isAbortError, signalFor } from '../api.js';
import { renderTimeSeries } from '../charts/line.js';
import { renderBars, renderDonut } from '../charts/bar.js';
import { formatNumber, labelFor, renderEmpty, renderError, renderSkeleton, renderTable } from '../charts/common.js';

const STATE = { days: 30 };

function kpi(label, value, unit = '') {
  const card = document.createElement('article');
  card.className = 'analytics__metric';
  const name = document.createElement('p');
  name.className = 'analytics__metric-label';
  name.textContent = label;
  const number = document.createElement('strong');
  number.className = 'analytics__metric-value';
  number.textContent = value === null || value === undefined ? '—' : formatNumber(value);
  if (unit) {
    const suffix = document.createElement('span');
    suffix.className = 'analytics__metric-unit';
    suffix.textContent = unit;
    number.append(suffix);
  }
  card.append(name, number);
  return card;
}

function dailySeries(rows, key) {
  const sorted = [...rows].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return {
    timestamps: sorted.map((row) => Math.floor(Date.parse(row.at) / 1000)),
    values: sorted.map((row) => row[key]),
  };
}

function renderKpis(container, data) {
  const { users, listings, author_share_percent: share } = data;
  container.replaceChildren(
    kpi('Всего пользователей', users.total),
    kpi('Активных', users.active),
    kpi('Заблокировано', users.banned),
    kpi('Модераторов', users.moderators),
    kpi(`Новых за ${data.days} дн.`, users.registered_in_window),
    kpi('Публикуют объявления', listings.authors_publishing),
    kpi('Доля авторов от всех', share, '%'),
    kpi('Опубликовано сейчас', listings.by_status?.published ?? 0),
  );
}

export async function loadBusiness(root) {
  const kpiBox = root.querySelector('[data-business-kpis]');
  const updated = root.querySelector('[data-business-updated]');
  if (!kpiBox) return;
  if (!kpiBox.childElementCount) renderSkeleton(kpiBox);
  try {
    const data = await fetchBusiness(STATE.days, signalFor('business'));
    const errors = Object.values(data.errors || {});
    if (data.users && data.listings) {
      renderKpis(kpiBox, data);
    } else {
      renderError(kpiBox, errors.join('; ') || 'Данные пользователей и объявлений недоступны.');
    }
    if (data.users) {
      const regs = dailySeries(data.users.registrations_by_day || [], 'registered');
      renderTimeSeries(root.querySelector('[data-business-regs]'), {
        timestamps: regs.timestamps,
        series: [{ label: 'Регистрации', values: regs.values, color: '#194ca0' }],
        bucketHours: 24,
        yLabel: 'чел.',
      });
    }
    if (data.listings) {
      const created = dailySeries(data.listings.created_by_day || [], 'created');
      renderTimeSeries(root.querySelector('[data-business-created]'), {
        timestamps: created.timestamps,
        series: [{ label: 'Создано объявлений', values: created.values, color: '#680a18' }],
        bucketHours: 24,
        yLabel: 'шт.',
      });
      renderBars(root.querySelector('[data-business-types]'),
        Object.entries(data.listings.by_business_type || {}).map(([label, value]) => ({ label, value })));
      renderDonut(root.querySelector('[data-business-statuses]'),
        Object.entries(data.listings.by_status || {}).map(([label, value]) => ({ label, value })));
    }
    const visits = root.querySelector('[data-business-visits]');
    if (data.errors?.visits) {
      renderError(visits, data.errors.visits);
    } else {
      const rows = data.page_visits || [];
      if (!rows.length) {
        renderEmpty(visits, 'Посещений за период пока нет.');
      } else {
        renderTable(visits, ['Страница', 'Посещений'], rows.map((row) => [labelFor(row.page), row.visits]));
      }
    }
    if (updated) updated.textContent = `Обновлено: ${new Date().toLocaleTimeString('ru-RU')}`;
  } catch (error) {
    if (isAbortError(error)) return;
    renderError(kpiBox, `Не удалось загрузить данные: ${error.message}`);
    if (updated) updated.textContent = 'Источник данных временно недоступен.';
  }
}

export function setBusinessDays(days) {
  STATE.days = [7, 30, 90].includes(Number(days)) ? Number(days) : 30;
}

