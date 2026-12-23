/**
 * Запросы страницы аналитики. Каждый блок получает собственный AbortController:
 * новый запрос отменяет предыдущий того же блока, поэтому гонки ответов исключены.
 */
import { getAnalyticsAlerts, getAnalyticsDashboard, getCatalogAnalytics, getModerationAnalytics } from '../../src/services/analytics.js';
import { apiRequest, API_BASE } from '../../src/services/api.js';

const controllers = new Map();

/** Возвращает сигнал для блока, отменяя предыдущий запрос этого блока. */
export function signalFor(blockKey) {
  controllers.get(blockKey)?.abort();
  const controller = new AbortController();
  controllers.set(blockKey, controller);
  return controller.signal;
}

export function cancelAll() {
  controllers.forEach((controller) => controller.abort());
  controllers.clear();
}

export function isAbortError(error) {
  return error?.name === 'AbortError';
}

const RANGES = new Set(['24h', '7d', '30d']);
export function safeRange(range) {
  return RANGES.has(range) ? range : '7d';
}

export const fetchPrometheusDashboard = (signal) => getAnalyticsDashboard({ signal });
export const fetchAlerts = (signal) => getAnalyticsAlerts({ signal });
export const fetchModeration = (range, signal) => getModerationAnalytics(safeRange(range), { signal });
export const fetchCatalog = (range, signal) => getCatalogAnalytics(safeRange(range), { signal });

export const fetchServices = (signal) => apiRequest(API_BASE.analytics, '/api/analytics/services', { signal });
export const fetchBusiness = (days, signal) => {
  const span = [7, 30, 90].includes(Number(days)) ? Number(days) : 30;
  return apiRequest(API_BASE.analytics, `/api/analytics/business?days=${span}`, { signal });
};
export const fetchServiceLogs = (service, limit, signal) => {
  const safeLimit = Math.max(10, Math.min(Number(limit) || 100, 200));
  return apiRequest(API_BASE.analytics, `/api/analytics/services/${encodeURIComponent(service)}/logs?limit=${safeLimit}`, { signal });
};
