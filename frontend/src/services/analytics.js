/* Для чего нужен этот файл:
 * Содержит правила работы этой части приложения. Сервисный слой связывает API, проверку данных и хранилище.
 */

/** Moderator dashboard and privacy-safe page timing APIs. */
import { API_BASE, apiRequest } from './api.js';

const allowedPages = new Set([
  'index.html', 'catalog.html', 'listing.html', 'favorites.html', 'my-listings.html',
  'profile.html', 'moderation-queue.html', 'moderation-detail.html', 'blacklist.html',
  'moderator-profile.html', 'moderator-favorites.html', 'messages.html', 'analytics.html',
  'create-listing.html', 'login.html', 'registration.html',
]);

export function getAnalyticsDashboard({ signal } = {}) {
  return apiRequest(API_BASE.analytics, '/api/analytics/dashboard', { signal });
}

export function getAnalyticsAlerts({ signal } = {}) {
  return apiRequest(API_BASE.analytics, '/api/analytics/alerts', { signal });
}

const ANALYTICS_RANGES = new Set(['24h', '7d', '30d']);

function safeRange(range) {
  return ANALYTICS_RANGES.has(range) ? range : '7d';
}

/** Moderation metrics (moderator-only on the gateway and in the service). */
export function getModerationAnalytics(range = '7d', { signal } = {}) {
  return apiRequest(API_BASE.moderation, `/api/v1/moderation/analytics/summary?range=${safeRange(range)}`, { signal });
}

/** Catalog metrics (moderator-only on the gateway). */
export function getCatalogAnalytics(range = '7d', { signal } = {}) {
  return apiRequest(API_BASE.search, `/api/search/analytics/summary?range=${safeRange(range)}`, { signal });
}

export function recordClientNavigation(page, durationMs) {
  if (!allowedPages.has(page) || !Number.isFinite(durationMs) || durationMs < 0 || durationMs > 120_000) {
    return Promise.resolve(null);
  }
  return apiRequest(API_BASE.analytics, '/api/analytics/client-navigation', {
    method: 'POST',
    retryAuth: false,
    body: JSON.stringify({ page, duration_ms: durationMs }),
  }).catch(() => null);
}

export async function rentEstimate(payload) {
  return apiRequest(API_BASE.analytics, '/api/v1/analytics/rent-estimate', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function investmentScore(payload) {
  return apiRequest(API_BASE.analytics, '/api/v1/analytics/investment-score', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function priceHistory(listingId) {
  return apiRequest(
    API_BASE.analytics,
    `/api/v1/analytics/history/${listingId}`
  );
}

export async function retrain() {
  return apiRequest(API_BASE.analytics, '/api/v1/analytics/retrain', {
    method: 'POST',
  });
}
