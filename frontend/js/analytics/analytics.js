/**
 * Точка входа страницы аналитики (analytics.html). Оболочка (вход, роль, сайдбар) — в app.js;
 * здесь только блоки и один таймер автообновления. Таймер создаётся единственным способом
 * (через scheduleRefresh) и никогда не дублируется: повторный вызов сначала его очищает.
 */
import { cancelAll } from './api.js';
import { loadModeration, setModerationRange } from './blocks/moderation.js';
import { loadBusiness, setBusinessDays } from './blocks/business.js';
import { bindServicesDetail, loadServices } from './blocks/services.js';
import { loadSystem } from './blocks/system.js';

const REFRESH_MS = 30000;
const state = { timer: null, started: false };

function refreshAll(root) {
  void loadModeration(root);
  void loadBusiness(root);
  void loadServices(root);
  void loadSystem(root);
}

function scheduleRefresh(root) {
  if (state.timer !== null) {
    clearInterval(state.timer);
    state.timer = null;
  }
  if (!document.hidden) {
    state.timer = setInterval(() => refreshAll(root), REFRESH_MS);
  }
}

function bindControls(root) {
  root.querySelector('[data-moderation-range]')?.addEventListener('change', (event) => {
    setModerationRange(event.target.value);
    void loadModeration(root);
  });
  root.querySelector('[data-business-range]')?.addEventListener('change', (event) => {
    setBusinessDays(event.target.value);
    void loadBusiness(root);
  });
  root.querySelector('[data-analytics-refresh-all]')?.addEventListener('click', () => {
    refreshAll(root);
    scheduleRefresh(root);
  });
  bindServicesDetail(root);
}

/** Запускается один раз из app.js, когда страница аналитики уже прошла проверку роли. */
export function startAnalytics() {
  const root = document.querySelector('[data-analytics-page]');
  if (!root || state.started) return;
  state.started = true;
  bindControls(root);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshAll(root);
    scheduleRefresh(root);
  });
  if (!document.hidden) refreshAll(root);
  scheduleRefresh(root);
}

/** Отмена запросов и таймера при уходе со страницы. */
export function stopAnalytics() {
  if (state.timer !== null) clearInterval(state.timer);
  state.timer = null;
  cancelAll();
}

window.addEventListener('pagehide', stopAnalytics);
