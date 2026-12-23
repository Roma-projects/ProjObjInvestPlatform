import {
  login,
  me,
  register,
  requestPasswordReset,
  resendVerificationCode,
  refresh,
  resetPassword,
  getPublicProfile,
  updateProfile,
  uploadAvatar,
  verifyEmail,
  logout,
} from '../src/services/auth.js';
import { restoreSession, getAccessToken, setAccessToken } from '../src/services/api.js';
import {
  createListing,
  beginEditListing,
  deleteListing,
  getListing,
  getListings,
  submitListing,
  updateListing,
  uploadListingFile,
  replaceListingPhoto,
  restoreListing,
} from '../src/services/listings.js';
import {
  addToBlacklist,
  decideModerationCase,
  getBlacklist,
  getModerationCase,
  getModerationCases,
  openModerationDocument,
  searchModerationUsers,
  removeFromBlacklist,
  removeFromCatalog,
} from '../src/services/moderation.js';
import { getPublishedListing, getSellerListings, search, searchMap } from '../src/services/search.js';
import { recordClientNavigation } from '../src/services/analytics.js';
import { startAnalytics } from './analytics/analytics.js';
import {
  getConversations,
  provisionTinodeAccount,
  getTinode,
  connectNotifications,
} from '../src/services/chat.js';
import {
  getNotifications,
  markNotificationsRead,
} from '../src/services/notifications.js';

const $ = (selector, root = document) => root?.querySelector(selector) || null;
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const currency = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const ACTIVE_DRAFT_KEY = 'mieroventure.active-listing-draft';
let loadedUser = null;
let currentCatalogFilters = {};
let catalogCursor = null;
let catalogItems = [];
let catalogTemplate = null;
let catalogLeafletMap = null;
let catalogMarkerLayer = null;
let selectedMapMarker = null;
let selectedMapListingId = null;
let notificationItems = [];
let notificationPreferences = null;
let notificationCenter = null;
let notificationList = null;
let notificationStatus = 'loading';
let notificationAuthenticated = false;
let notificationSocket = null;
let notificationConnectInProgress = false;
let notificationReconnectTimer = null;
let activeNotificationBell = null;

async function refreshMessageBadges() {
  const badges = $$('[data-unread-messages]');
  if (!badges.length || !getAccessToken()) return;

  try {
    const response = await getConversations();
    const unread = (response.items || []).reduce((total, conversation) => {
      const count = Number(conversation.unread_count);
      return total + (Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0);
    }, 0);

    badges.forEach((badge) => {
      badge.hidden = unread === 0;
      badge.textContent = unread > 99 ? '99+' : String(unread);
      badge.setAttribute('aria-label', `${unread} непрочитанных сообщений`);
    });
  } catch {
    badges.forEach((badge) => { badge.hidden = true; });
  }
}

function notify(message, kind = 'info') {
  let toast = $('.miero-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.className = 'miero-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    document.body.append(toast);
  }
  toast.textContent = message;
  toast.classList.toggle('miero-toast--error', kind === 'error');
  clearTimeout(notify.timeout);
  notify.timeout = setTimeout(() => toast.remove(), 5200);
}

function confirmDialog({ title, message, confirmLabel = 'Подтвердить', cancelLabel = 'Отмена' }) {
  return new Promise((resolve) => {
    let dialog = $('.miero-confirm');
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.className = 'miero-confirm';
      document.body.append(dialog);
    }
    dialog.innerHTML = `
      <form class="miero-confirm__form">
        <h2 class="miero-confirm__title">${title}</h2>
        <p class="miero-confirm__text">${message}</p>
        <div class="miero-confirm__actions">
          <button type="button" class="miero-confirm__cancel" data-confirm-cancel>${cancelLabel}</button>
          <button type="submit" class="miero-confirm__confirm">${confirmLabel}</button>
        </div>
      </form>`;
    const settle = (value) => {
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    $('[data-confirm-cancel]', dialog).addEventListener('click', () => settle(false));
    dialog.addEventListener('cancel', () => settle(false));
    $('.miero-confirm__form', dialog).addEventListener('submit', (event) => {
      event.preventDefault();
      settle(true);
    }, { once: true });
    dialog.showModal();
  });
}

const notificationContent = {
  'message.new': {
    title: 'Новое сообщение',
    body: 'Вам пришло новое сообщение. Откройте переписку, чтобы прочитать и ответить.',
  },
  'auth.security_event': {
    title: 'Событие безопасности аккаунта',
    body: 'В вашем аккаунте зафиксировано действие, связанное с безопасностью. Если это были не вы, смените пароль.',
  },
  'listing.creation.started': {
    title: 'Объявление отправлено на проверку',
    body: 'Ваше объявление принято и отправлено на проверку. Мы сообщим о результате.',
  },
  'listing.creation.completed': {
    title: 'Объявление опубликовано',
    body: 'Поздравляем! Ваше объявление прошло проверку и опубликовано в каталоге.',
  },
  'listing.moderation.requested': {
    title: 'Объявление ожидает проверки',
    body: 'Ваше объявление передано на проверку модератору. Это может занять некоторое время.',
  },
  'listing.rejected': {
    title: 'Объявление отклонено',
    body: (item) => item.payload?.reason || 'Ваше объявление не прошло проверку. Проверьте данные и отправьте объявление повторно.',
  },
  'listing.removed': {
    title: 'Объявление снято с публикации',
    body: (item) => item.payload?.reason || 'Ваше объявление снято с публикации и больше не отображается в каталоге.',
  },
  'moderation.listing.removed': {
    title: 'Объявление снято с публикации',
    body: (item) => item.payload?.reason || 'Ваше объявление снято с публикации модератором.',
  },
  'listing.created': {
    title: 'Объявление создано',
    body: 'Черновик объявления создан. Заполните данные и отправьте его на проверку.',
  },
  'listing.updated': {
    title: 'Объявление обновлено',
    body: 'Данные вашего объявления обновлены.',
  },
  'listing.deleted': {
    title: 'Объявление удалено',
    body: 'Объявление удалено.',
  },
  'platform.error': {
    title: 'Неисправность платформы',
    body: (item) => item.payload?.reason || 'На платформе обнаружена неисправность.',
  },
};

function notificationTypeOf(item) {
  return typeof item.type === 'string' ? item.type : '';
}

function notificationContentOf(item) {
  const type = notificationTypeOf(item);
  if (Object.hasOwn(notificationContent, type)) return notificationContent[type];
  if (type.startsWith('listing.') || type.startsWith('moderation.listing.')) {
    return { title: 'Обновление по объявлению', body: 'Статус вашего объявления изменился.' };
  }
  return { title: 'Уведомление', body: 'У вас новое уведомление.' };
}

function notificationTitle(item) {
  return notificationContentOf(item).title;
}

function notificationBody(item) {
  const content = notificationContentOf(item);
  return typeof content.body === 'function' ? content.body(item) : content.body;
}

function notificationDescription(item) {
  return notificationBody(item).slice(0, 140);
}

function notificationCategory(type) {
  if (type === 'message.new') return 'messages';
  if (type === 'auth.security_event') return 'security';
  if (type.startsWith('listing.') || type.startsWith('moderation.listing.')) return 'listing';
  return '';
}

function notificationEnabled(item) {
  const category = notificationCategory(notificationTypeOf(item));
  if (!category || !notificationPreferences) return true;
  return notificationPreferences[category] !== false;
}

// Только по этим событиям объявление гарантированно опубликовано и доступно в каталоге.
// Для остальных (черновик, на проверке, отклонено, снято, заблокировано) ведём в «Мои объявления»,
// чтобы пользователь не попадал на несуществующую или уже удалённую карточку.
const PUBLISHED_LISTING_EVENTS = new Set(['listing.creation.completed']);

function notificationDestination(item) {
  if (item.type === 'message.new') {
    const peerId = item.payload?.sender_id;
    const messagesPage = loadedUser?.role === 'moderator' ? 'moderator-messages.html' : 'messages.html';
    return /^[0-9a-f-]{36}$/i.test(String(peerId || ''))
      ? `${messagesPage}#${encodeURIComponent(peerId)}`
      : messagesPage;
  }
  if (item.payload?.listing_id) {
    return PUBLISHED_LISTING_EVENTS.has(item.type)
      ? listingUrl(item.payload.listing_id)
      : 'my-listings.html';
  }
  return '';
}

function updateNotificationBadges() {
  const unread = notificationItems.filter((item) => !item.is_read && notificationEnabled(item)).length;
  $$('.page-head__bell, .hero__bell, .detail__bell').forEach((button) => {
    let badge = $('.notification-bell__badge', button);
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'notification-bell__badge';
      badge.setAttribute('aria-hidden', 'true');
      button.append(badge);
    }
    badge.hidden = unread === 0;
    badge.textContent = unread > 99 ? '99+' : String(unread);
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', 'notification-center');
    button.setAttribute('aria-expanded', String(!notificationCenter?.hidden && activeNotificationBell === button));
    button.setAttribute('aria-label', unread ? `Уведомления, непрочитанных: ${unread}` : 'Уведомления');
  });
}

function renderNotificationPanel() {
  if (!notificationList) return;
  notificationList.replaceChildren();
  if (!notificationAuthenticated) {
    const empty = document.createElement('p');
    empty.className = 'notification-center__message';
    empty.append('Войдите, чтобы посмотреть уведомления. ');
    const login = document.createElement('a');
    login.href = 'login.html';
    login.textContent = 'Войти';
    empty.append(login);
    notificationList.append(empty);
    return;
  }
  if (notificationStatus === 'loading' && !notificationItems.length) {
    const loading = document.createElement('p');
    loading.className = 'notification-center__message';
    loading.textContent = 'Загружаем уведомления…';
    notificationList.append(loading);
    return;
  }
  if (notificationStatus === 'error' && !notificationItems.length) {
    const error = document.createElement('p');
    error.className = 'notification-center__message';
    error.textContent = 'Не удалось загрузить уведомления. Попробуйте ещё раз.';
    notificationList.append(error);
    return;
  }
  const visibleItems = notificationItems.filter(notificationEnabled);
  if (!visibleItems.length) {
    const empty = document.createElement('p');
    empty.className = 'notification-center__message';
    empty.textContent = 'Уведомлений пока нет.';
    notificationList.append(empty);
    return;
  }
  visibleItems.forEach((item) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `notification-center__item${item.is_read ? '' : ' is-unread'}`;
    row.dataset.eventId = item.event_id || '';
    const title = document.createElement('span');
    title.className = 'notification-center__title';
    title.textContent = notificationTitle(item);
    row.append(title);
    const description = notificationDescription(item);
    if (description) {
      const text = document.createElement('span');
      text.className = 'notification-center__description';
      text.textContent = description;
      row.append(text);
    }
    if (item.created_at) {
      const time = document.createElement('time');
      time.className = 'notification-center__time';
      time.dateTime = item.created_at;
      const date = new Date(item.created_at);
      time.textContent = Number.isNaN(date.getTime()) ? '' : date.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
      row.append(time);
    }
    row.addEventListener('click', async () => {
      await markNotificationItemsRead([item]);
      closeNotificationPanel();
      showNotificationDetail(item);
    });
    notificationList.append(row);
  });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function showNotificationDetail(item) {
  const destination = notificationDestination(item);
  const date = item.created_at ? new Date(item.created_at) : null;
  const timeText = date && !Number.isNaN(date.getTime())
    ? date.toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' })
    : '';

  const dialog = document.createElement('dialog');
  dialog.className = 'miero-dialog miero-notification';
  dialog.innerHTML = `
    <div class="miero-notification__head">
      <h2 class="miero-notification__title">${escapeHtml(notificationTitle(item))}</h2>
      ${timeText ? `<time class="miero-notification__time">${escapeHtml(timeText)}</time>` : ''}
    </div>
    <p class="miero-notification__text">${escapeHtml(notificationBody(item))}</p>
    <div class="miero-dialog__actions">
      <button type="button" class="miero-notification__close" data-close>Закрыть</button>
      ${destination ? `<button type="button" class="miero-notification__go" data-go>Перейти</button>` : ''}
    </div>`;
  document.body.append(dialog);
  $('[data-close]', dialog).addEventListener('click', () => dialog.close());
  const go = $('[data-go]', dialog);
  if (go) go.addEventListener('click', () => { dialog.close(); location.href = destination; });
  dialog.addEventListener('cancel', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  dialog.showModal();
}

function ensureNotificationPanel() {
  if (notificationCenter) return;
  const panel = document.createElement('section');
  panel.id = 'notification-center';
  panel.className = 'notification-center';
  panel.hidden = true;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Уведомления');
  const header = document.createElement('header');
  header.className = 'notification-center__header';
  const heading = document.createElement('h2');
  heading.textContent = 'Уведомления';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'notification-center__close';
  close.setAttribute('aria-label', 'Закрыть уведомления');
  close.textContent = '×';
  close.addEventListener('click', closeNotificationPanel);
  header.append(heading, close);
  const list = document.createElement('div');
  list.className = 'notification-center__list';
  list.setAttribute('aria-live', 'polite');
  panel.append(header, list);
  document.body.append(panel);
  notificationCenter = panel;
  notificationList = list;
  updateNotificationBadges();
  renderNotificationPanel();
}

function positionNotificationPanel(button) {
  if (!notificationCenter || !button) return;
  const rect = button.getBoundingClientRect();
  const width = Math.min(370, window.innerWidth - 24);
  const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
  const estimatedHeight = Math.min(notificationCenter.scrollHeight || 420, Math.max(240, window.innerHeight - 24));
  const top = rect.bottom + estimatedHeight + 12 > window.innerHeight
    ? Math.max(12, rect.top - estimatedHeight - 8)
    : rect.bottom + 8;
  notificationCenter.style.left = `${left}px`;
  notificationCenter.style.top = `${top}px`;
}

function closeNotificationPanel() {
  if (!notificationCenter) return;
  notificationCenter.hidden = true;
  if (activeNotificationBell) activeNotificationBell.setAttribute('aria-expanded', 'false');
  activeNotificationBell = null;
}

async function refreshNotificationHistory() {
  notificationStatus = 'loading';
  renderNotificationPanel();
  try {
    const response = await getNotifications();
    notificationItems = asItems(response);
    notificationStatus = 'ready';
    updateNotificationBadges();
    renderNotificationPanel();
    return true;
  } catch {
    notificationStatus = 'error';
    renderNotificationPanel();
    return false;
  }
}

async function markNotificationItemsRead(items) {
  const unread = items.filter((item) => item.event_id && !item.is_read);
  if (!unread.length) return;
  try {
    await markNotificationsRead(unread.map((item) => item.event_id));
    const ids = new Set(unread.map((item) => item.event_id));
    notificationItems = notificationItems.map((item) => ids.has(item.event_id) ? { ...item, is_read: true } : item);
    updateNotificationBadges();
    renderNotificationPanel();
  } catch { /* Keep unread items visible if the server could not save the read state. */ }
}

function receiveNotification(item) {
  if (!item || typeof item !== 'object') return;
  if (!notificationEnabled(item)) return;
  const existing = notificationItems.find((row) => row.event_id && row.event_id === item.event_id);
  const merged = existing ? { ...item, is_read: existing.is_read || item.is_read } : item;
  notificationItems = [merged, ...notificationItems.filter((row) => row.event_id !== item.event_id)].slice(0, 100);
  notificationStatus = 'ready';
  updateNotificationBadges();
  renderNotificationPanel();
  document.dispatchEvent(new CustomEvent('miero:notification', { detail: merged }));
  if (item.type === 'message.new') void refreshMessageBadges();
  if (notificationCenter && !notificationCenter.hidden) void markNotificationItemsRead([merged]);
}

async function connectNotificationSocket() {
  if (!notificationAuthenticated || notificationSocket || notificationConnectInProgress) return;
  notificationConnectInProgress = true;
  try {
    notificationSocket = await connectNotifications({
      onEvent: receiveNotification,
      onClose: (event) => {
        notificationSocket = null;
        if (event.code === 4403 || event.code === 4429) return;
        if (notificationAuthenticated && !notificationReconnectTimer) {
          notificationReconnectTimer = setTimeout(() => {
            notificationReconnectTimer = null;
            void connectNotificationSocket();
          }, 3000);
        }
      },
    });
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      notificationAuthenticated = false;
      updateNotificationBadges();
      return;
    }
    if (notificationAuthenticated && !notificationReconnectTimer) {
      notificationReconnectTimer = setTimeout(() => {
        notificationReconnectTimer = null;
        void connectNotificationSocket();
      }, 5000);
    }
  } finally {
    notificationConnectInProgress = false;
  }
}

async function initializeNotificationCenter(user) {
  const buttons = $$('.page-head__bell, .hero__bell, .detail__bell');
  const hasNotificationPanel = buttons.length > 0;
  if (!hasNotificationPanel && !$('#messages-app')) return;
  if (hasNotificationPanel) {
    ensureNotificationPanel();
    buttons.forEach((button) => button.addEventListener('click', async () => {
      if (!notificationCenter.hidden && activeNotificationBell === button) {
        closeNotificationPanel();
        return;
      }
      activeNotificationBell = button;
      notificationCenter.hidden = false;
      positionNotificationPanel(button);
      updateNotificationBadges();
      if (notificationAuthenticated) {
        await refreshNotificationHistory();
        positionNotificationPanel(button);
        await markNotificationItemsRead(notificationItems);
      } else {
        renderNotificationPanel();
        positionNotificationPanel(button);
      }
    }));
    document.addEventListener('click', (event) => {
      if (notificationCenter.hidden || notificationCenter.contains(event.target)) return;
      if (event.target.closest('.page-head__bell, .hero__bell, .detail__bell')) return;
      closeNotificationPanel();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && notificationCenter && !notificationCenter.hidden) closeNotificationPanel();
    });
    window.addEventListener('resize', () => {
      if (notificationCenter && !notificationCenter.hidden) positionNotificationPanel(activeNotificationBell);
    });
  }

  notificationAuthenticated = Boolean(user);
  notificationPreferences = user?.notification_preferences || null;
  if (!notificationAuthenticated) {
    notificationStatus = 'ready';
    updateNotificationBadges();
    renderNotificationPanel();
    return;
  }
  if (hasNotificationPanel) await refreshNotificationHistory();
  void connectNotificationSocket();
}

function emptyState(text, linkLabel, linkHref) {
  const box = document.createElement('div');
  box.className = 'miero-empty';
  box.textContent = text;
  if (linkLabel && linkHref) {
    box.append(' ');
    const link = document.createElement('a');
    link.href = linkHref;
    link.textContent = linkLabel;
    box.append(link);
  }
  return box;
}

function asItems(response) {
  if (Array.isArray(response)) return response;
  return Array.isArray(response?.items) ? response.items : [];
}

function formatMoney(value) {
  const number = Number(value);
  return Number.isFinite(number) ? `${currency.format(number)} ₽` : 'Цена не указана';
}

function safeInternalDestination(value, fallback = 'profile.html') {
  try {
    const target = new URL(value || fallback, location.href);
    const appRoot = new URL('.', location.href).pathname;
    if (target.origin !== location.origin || !target.pathname.startsWith(appRoot)) return fallback;
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return fallback;
  }
}

function localizedStatus(status) {
  return ({
    draft: 'Черновик',
    processing: 'Идёт проверка',
    on_moderation: 'На модерации',
    published: 'Опубликовано',
    removed: 'Снято модератором',
    blocked: 'Заблокировано',
    rejected: 'Отклонено',
    withdrawn: 'Снято с публикации',
  })[status] || status || '—';
}

function listingIdFromHash() {
  try {
    const queryId = new URLSearchParams(location.search).get('id');
    const value = queryId || decodeURIComponent(location.hash.slice(1));
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value : '';
  } catch { return ''; }
}

function listingUrl(id) {
  return `listing.html?id=${encodeURIComponent(id)}`;
}

function isNewListingRoute() {
  return location.hash === '#new' || new URLSearchParams(location.search).get('new') === '1';
}

function newListingUrl() {
  return 'create-listing.html#new';
}

function placeImage(element, url) {
  if (!element) return;
  if (!url) {
    element.style.backgroundImage = '';
    element.classList.add('placeholder');
    return;
  }
  element.classList.remove('placeholder');
  element.style.backgroundImage = `url("${String(url).replaceAll('"', '%22')}")`;
  element.style.backgroundPosition = 'center';
  element.style.backgroundSize = 'cover';
}

function updateIconFavorite(button, active) {
  button.classList.toggle('is-active', active);
  button.setAttribute('aria-pressed', String(active));
  button.setAttribute('aria-label', active ? 'Убрать из избранного' : 'Добавить в избранное');
  const image = $('img', button);
  if (image) image.src = active ? '/assets/icons/heart-filled.svg' : '/assets/icons/heart.svg';
}

function favoriteIds() {
  try {
    const values = JSON.parse(localStorage.getItem('mieroventure.favorites') || '[]');
    return Array.isArray(values) ? values.map(String) : [];
  } catch {
    return [];
  }
}

function saveFavorite(id, active) {
  if (!id) return false;
  const values = new Set(favoriteIds());
  if (active) values.add(String(id));
  else values.delete(String(id));
  try { localStorage.setItem('mieroventure.favorites', JSON.stringify([...values])); } catch { /* storage can be disabled */ }
  return true;
}

function safeModerationImage(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const url = new URL(value, location.origin);
    return url.origin === location.origin && ['http:', 'https:'].includes(url.protocol) ? url.href : '';
  } catch { return ''; }
}

function setModerationImage(element, url) {
  if (!element) return;
  element.style.backgroundImage = url ? `url("${url.replaceAll('"', '%22')}")` : '';
  element.classList.toggle('placeholder', !url);
  element.style.backgroundPosition = 'center'; element.style.backgroundSize = 'cover';
}

function setIconText(item, text) {
  if (!item) return;
  const textNode = [...item.childNodes].reverse().find((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
  if (textNode) textNode.textContent = ` ${text}`;
  else item.append(document.createTextNode(text));
}

function createCatalogCard(item) {
  const card = document.createElement('article');
  card.className = 'card';

  const image = document.createElement('div');
  image.className = 'card__image placeholder';
  image.setAttribute('role', 'img');
  image.setAttribute('aria-label', 'Фото объявления');

  const body = document.createElement('div');
  body.className = 'card__body';
  const title = document.createElement('h2');
  title.className = 'card__title';
  const price = document.createElement('p');
  price.className = 'card__price';
  const meta = document.createElement('ul');
  meta.className = 'card__meta';
  for (const [icon, label] of [
    ['/assets/icons/circle-check.svg', 'Проверка'],
    ['/assets/icons/local.svg', 'Город'],
    ['/assets/icons/post.svg', 'Категория'],
  ]) {
    const row = document.createElement('li');
    const iconWrap = document.createElement('span');
    iconWrap.className = 'icon icon--15';
    iconWrap.setAttribute('aria-hidden', 'true');
    const iconImage = document.createElement('img');
    iconImage.src = icon;
    iconImage.alt = '';
    iconImage.setAttribute('aria-hidden', 'true');
    iconWrap.append(iconImage);
    row.append(iconWrap, document.createTextNode(` ${label}`));
    meta.append(row);
  }
  const more = document.createElement('a');
  more.className = 'card__more';
  more.append(document.createTextNode('Подробнее '));
  const arrow = document.createElement('span');
  arrow.className = 'icon icon--12';
  arrow.setAttribute('aria-hidden', 'true');
  const arrowImage = document.createElement('img');
  arrowImage.src = '/assets/icons/arrow.svg';
  arrowImage.alt = '';
  arrowImage.setAttribute('aria-hidden', 'true');
  arrow.append(arrowImage);
  more.append(arrow);
  body.append(title, price, meta, more);

  const favorite = document.createElement('button');
  favorite.className = 'card__fav heart';
  favorite.type = 'button';
  favorite.setAttribute('aria-label', 'Добавить в избранное');
  favorite.setAttribute('aria-pressed', 'false');
  const heart = document.createElement('span');
  heart.className = 'icon icon--24';
  heart.setAttribute('aria-hidden', 'true');
  const heartImage = document.createElement('img');
  heartImage.src = '/assets/icons/heart.svg';
  heartImage.alt = '';
  heartImage.setAttribute('aria-hidden', 'true');
  heart.append(heartImage);
  favorite.append(heart);

  card.append(image, body, favorite);
  setCardDetails(card, item);
  return card;
}

function setCardDetails(card, item) {
  const id = item.listing_id || item.id;
  card.dataset.listingId = id || '';
  $('.card__title', card)?.replaceChildren(document.createTextNode(item.business_name || 'Бизнес на продаже'));
  $('.card__price', card)?.replaceChildren(document.createTextNode(formatMoney(item.sale_price)));
  const meta = $$('.card__meta li', card);
  setIconText(meta[0], item.verification_status === 'deep' ? 'Глубокая проверка' : 'Базовая проверка');
  setIconText(meta[1], item.location?.city || 'Город не указан');
  setIconText(meta[2], displayEnum(item.business_type) || 'Другое');
  const more = $('.card__more', card);
  if (more && id) more.href = listingUrl(id);
  const image = item.main_photo || item.photos?.[0];
  placeImage($('.card__image', card), image);
  const favorite = $('.card__fav', card);
  if (favorite) {
    const active = favoriteIds().includes(String(id));
    updateIconFavorite(favorite, active);
  }
}

function collectCatalogFilters(form) {
  const val = (name) => form.elements.namedItem(name)?.value?.trim() || '';
  const checked = (name) => $$(`[name="${name}"]:checked`, form).map((input) => input.value).filter((value) => value && value !== 'all');
  const numberOrUndefined = (value) => value ? Number(value.replace(/\s/g, '').replace(',', '.')) : undefined;
  const types = checked('business_type');
  const deals = checked('deal_composition');
  const properties = checked('property_type');
  const conditions = checked('condition');
  const transfers = checked('transfer_method');
  const trends = checked('revenue_trend');
  const category = $$('[name="sort_category"]:checked', form)[0]?.value;
  const priceSort = $$('[name="sort_price"]:checked', form)[0]?.value;
  const sort = priceSort === 'asc' ? 'price_asc' : priceSort === 'desc' ? 'price_desc' : 'newest';
  const filters = {
    q: val('q') || undefined,
    business_type: types.length ? types : undefined,
    deal_composition: deals.length ? deals : undefined,
    property_type: properties.length ? properties : undefined,
    property_condition: conditions.length ? conditions : undefined,
    transfer_method: transfers.length ? transfers : undefined,
    revenue_trend: trends.length ? trends : undefined,
    min_price: numberOrUndefined(val('price_from')),
    max_price: numberOrUndefined(val('price_to')),
    city: val('city') || undefined,
    verification_status: category && category !== 'all' ? category : undefined,
    sort,
    limit: 20,
  };
  return Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== undefined && value !== ''));
}

async function loadCatalog(form, append = false) {
  const container = $('.cards');
  if (!container) return;
  if (!append) {
    currentCatalogFilters = collectCatalogFilters(form);
    catalogCursor = null;
    catalogItems = [];
    container.replaceChildren(emptyState('Загрузка каталога…'));
  }
  const payload = { ...currentCatalogFilters, ...(append && catalogCursor ? { cursor: catalogCursor } : {}) };
  container.classList.add('miero-loading');
  try {
    const result = await search(payload);
    if (!append) await loadCatalogMap(currentCatalogFilters, true);
    const items = asItems(result);
    catalogCursor = result?.next_cursor || null;
    catalogItems = append ? [...catalogItems, ...items] : items;
    if (!append) container.replaceChildren();
    if (!items.length && !append) {
      container.append(emptyState('По этим фильтрам бизнес не найден. Измените параметры поиска.'));
    } else {
      items.forEach((item) => {
        container.append(createCatalogCard(item));
      });
    }
    let more = $('.miero-load-more');
    if (catalogCursor) {
      if (!more) {
        more = document.createElement('button');
        more.className = 'miero-load-more';
        more.type = 'button';
        more.textContent = 'Показать ещё';
        container.after(more);
        more.addEventListener('click', () => loadCatalog(form, true));
      }
      more.hidden = false;
    } else if (more) {
      more.hidden = true;
    }
  } catch (error) {
    container.replaceChildren(emptyState(`Не удалось загрузить каталог: ${error.message}`));
    notify(error.message, 'error');
  } finally {
    container.classList.remove('miero-loading');
  }
}

function addOpenStreetMapTiles(map) {
  const template = $('meta[name="miero-map-tiles"]')?.content
    || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  window.L.tileLayer(template, {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
  }).addTo(map);
}

function selectCatalogMapItem(item, marker) {
  if (selectedMapMarker && selectedMapMarker !== marker) {
    selectedMapMarker.setStyle({ color: '#ffffff', weight: 2, fillColor: '#680A18', fillOpacity: 0.92 });
  }
  selectedMapMarker = marker;
  selectedMapListingId = String(item.listing_id);
  marker.setStyle({ color: '#680A18', weight: 3, fillColor: '#D9C6A5', fillOpacity: 1 });
  const panel = $('#catalog-map-selection');
  const hint = $('.catalog-map__hint', panel);
  const title = $('.catalog-map__selected-title', panel);
  const price = $('.catalog-map__selected-price', panel);
  const city = $('.catalog-map__selected-city', panel);
  const details = $('#catalog-map-details');
  if (hint) hint.hidden = true;
  if (title) { title.hidden = false; title.textContent = item.business_name || 'Бизнес на продаже'; }
  if (price) {
    price.hidden = false;
    price.textContent = item.sale_price === null || item.sale_price === undefined ? 'Цена не указана' : formatMoney(item.sale_price);
  }
  if (city) {
    city.hidden = !item.city;
    city.textContent = item.city
      ? `${item.city}${item.coordinate_precision === 'city' ? ' · приблизительная точка' : ''}`
      : (item.coordinate_precision === 'city' ? 'Приблизительная точка: центр города' : '');
    city.hidden = !city.textContent;
  }
  if (details) details.hidden = false;
}

async function openListingFromMap() {
  if (!selectedMapListingId) return;
  const destination = listingUrl(selectedMapListingId);
  if (getAccessToken()) {
    try {
      await me();
      location.href = destination;
      return;
    } catch {
      setAccessToken(null);
    }
  }
  location.href = destination;
}

async function loadCatalogMap(filters = {}, fitMap = false) {
  const canvas = $('#catalog-map-canvas');
  if (!canvas) return;
  const status = $('#catalog-map-status');
  const count = $('#catalog-map-count');
  if (!window.L) {
    if (status) status.textContent = 'Не удалось загрузить библиотеку карты. Обновите страницу позже.';
    return;
  }
  if (!catalogLeafletMap) {
    catalogLeafletMap = window.L.map(canvas, { scrollWheelZoom: false }).setView([61, 90], 3);
    addOpenStreetMapTiles(catalogLeafletMap);
    catalogMarkerLayer = window.L.layerGroup().addTo(catalogLeafletMap);
    $('#catalog-map-details')?.addEventListener('click', openListingFromMap);
    requestAnimationFrame(() => catalogLeafletMap?.invalidateSize());
  }
  if (status) status.textContent = 'Загружаем объявления…';
  try {
    const result = await searchMap(filters);
    const items = asItems(result);
    catalogMarkerLayer.clearLayers();
    selectedMapMarker = null;
    selectedMapListingId = null;
    const hint = $('.catalog-map__hint');
    const title = $('.catalog-map__selected-title');
    const price = $('.catalog-map__selected-price');
    const city = $('.catalog-map__selected-city');
    const details = $('#catalog-map-details');
    if (hint) hint.hidden = false;
    [title, price, city].forEach((node) => { if (node) { node.hidden = true; node.textContent = ''; } });
    if (details) details.hidden = true;
    const points = [];
    items.forEach((item) => {
      const latitude = Number(item.latitude);
      const longitude = Number(item.longitude);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
      const marker = window.L.circleMarker([latitude, longitude], {
        radius: 8,
        color: '#ffffff',
        weight: 2,
        fillColor: '#680A18',
        fillOpacity: 0.92,
        className: 'miero-map-marker',
      });
      marker.on('click', () => selectCatalogMapItem(item, marker));
      marker.addTo(catalogMarkerLayer);
      points.push([latitude, longitude]);
    });
    if (count) count.textContent = `${result.total ?? items.length} на карте`;
    if (status) {
      const messages = [];
      if (result.unlocated) messages.push(`${result.unlocated} объявл. без координат`);
      if (result.truncated) messages.push('показана первая часть объектов — уточните фильтры');
      status.textContent = messages.join(' · ');
    }
    if (points.length && fitMap) {
      if (points.length === 1) catalogLeafletMap.setView(points[0], items[0]?.coordinate_precision === 'city' ? 11 : 13);
      else catalogLeafletMap.fitBounds(points, { padding: [24, 24], maxZoom: 13 });
    }
    requestAnimationFrame(() => catalogLeafletMap?.invalidateSize());
  } catch (error) {
    if (status) status.textContent = `Карта временно недоступна: ${error.message}`;
  }
}

function bindCatalog() {
  const form = $('.catalog-form');
  if (!form) return;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    loadCatalog(form);
  });
  form.addEventListener('reset', () => setTimeout(() => loadCatalog(form), 0));
  if (location.pathname.endsWith('/catalog.html')) loadCatalog(form);
}

/**
 * Навигация по роли. Сайдбар скрыт CSS-правилом (app.css), пока data-app-role не выставлен,
 * поэтому пользователь никогда не видит навигацию другой роли: сначала готовится нужный сайдбар,
 * затем атрибут открывает его. Права доступа по-прежнему проверяются только на сервере.
 */
const MODERATOR_NAV_SOURCE = 'moderation-queue.html';

async function loadModeratorNavigation() {
  const response = await fetch(MODERATOR_NAV_SOURCE, { credentials: 'same-origin' });
  if (!response.ok) throw new Error('Не удалось загрузить навигацию модератора');
  const page = new DOMParser().parseFromString(await response.text(), 'text/html');
  return $('.sidebar .nav', page);
}

async function applyRoleNavigation() {
  const nav = $('.sidebar .nav');
  // Moderator pages already ship the moderator navigation in their HTML: no network swap, no flicker.
  const hasModeratorNavigation = Boolean(nav?.querySelector('.nav__link[href="moderation-queue.html"]'));
  if (loadedUser?.role === 'moderator' && nav && nav.dataset.roleNavigation !== 'moderator' && !hasModeratorNavigation) {
    try {
      const moderatorNav = await loadModeratorNavigation();
      if (moderatorNav) {
        const currentHref = pageName();
        moderatorNav.querySelectorAll('.nav__link').forEach((link) => {
          link.classList.remove('nav__link--active');
          link.removeAttribute('aria-current');
        });
        const activeLink = moderatorNav.querySelector(`.nav__link[href="${currentHref}"]`)
          || moderatorNav.querySelector('.nav__link[href="catalog.html"]');
        activeLink?.classList.add('nav__link--active');
        activeLink?.setAttribute('aria-current', 'page');
        moderatorNav.dataset.roleNavigation = 'moderator';
        nav.replaceWith(moderatorNav);
      }
    } catch {
      // Keep the user navigation if the moderator template cannot be loaded.
    }
  }
  document.documentElement.dataset.appRole = loadedUser ? (loadedUser.role === 'moderator' ? 'moderator' : 'user') : 'guest';
}

function createListingCardTemplate() {
  const card = document.createElement('article');
  card.className = 'listing';
  const image = document.createElement('div');
  image.className = 'listing__image placeholder';
  image.setAttribute('role', 'img');
  image.setAttribute('aria-label', 'Фото объявления');
  const main = document.createElement('div');
  main.className = 'listing__main';
  const title = document.createElement('h3');
  title.className = 'listing__title';
  const meta = document.createElement('ul');
  meta.className = 'listing__meta';
  for (const iconName of ['local', 'post']) {
    const row = document.createElement('li');
    const icon = document.createElement('span');
    icon.className = 'icon icon--15';
    icon.setAttribute('aria-hidden', 'true');
    const image = document.createElement('img');
    image.src = `/assets/icons/${iconName}.svg`;
    image.alt = '';
    image.setAttribute('aria-hidden', 'true');
    icon.append(image);
    row.append(icon);
    meta.append(row);
  }
  const price = document.createElement('p');
  price.className = 'listing__price';
  main.append(title, meta, price);
  const description = document.createElement('div');
  description.className = 'listing__desc';
  const descriptionTitle = document.createElement('p');
  descriptionTitle.className = 'listing__desc-title';
  descriptionTitle.textContent = 'Краткое описание';
  const descriptionText = document.createElement('p');
  descriptionText.className = 'listing__desc-text';
  description.append(descriptionTitle, descriptionText);
  const aside = document.createElement('div');
  aside.className = 'listing__aside';
  const top = document.createElement('div');
  top.className = 'listing__top';
  const status = document.createElement('span');
  status.className = 'status';
  const favorite = document.createElement('button');
  favorite.className = 'listing__fav';
  favorite.type = 'button';
  favorite.setAttribute('aria-label', 'Убрать из избранного');
  const heart = document.createElement('span');
  heart.className = 'icon icon--24';
  heart.setAttribute('aria-hidden', 'true');
  const heartImage = document.createElement('img');
  heartImage.src = '/assets/icons/heart-filled.svg';
  heartImage.alt = '';
  heartImage.setAttribute('aria-hidden', 'true');
  heart.append(heartImage);
  favorite.append(heart);
  top.append(status, favorite);
  const info = document.createElement('div');
  info.className = 'listing__info';
  const check = document.createElement('p');
  check.className = 'listing__check';
  const date = document.createElement('p');
  date.className = 'listing__date';
  info.append(check, date);
  aside.append(top, info);
  card.append(image, main, description, aside);
  return card;
}

function listingCardFrom(item, template, favoriteMode = false, destination = 'listing') {
  template ||= createListingCardTemplate();
  const card = template.cloneNode(true);
  const id = item.listing_id || item.id;
  card.dataset.listingId = id || '';
  $('.listing__title', card)?.replaceChildren(document.createTextNode(item.business_name || 'Бизнес на продаже'));
  $('.listing__price', card)?.replaceChildren(document.createTextNode(formatMoney(item.sale_price)));
  $('.listing__desc-text', card)?.replaceChildren(document.createTextNode(item.short_description || 'Описание не заполнено'));
  const meta = $$('.listing__meta li', card);
  setIconText(meta[0], item.location?.city || item.city || 'Город не указан');
  setIconText(meta[1], displayEnum(item.business_type) || 'Другое');
  placeImage($('.listing__image', card), item.main_photo || item.files?.main_photo || item.photos?.[0]);
  const check = $('.listing__check', card);
  if (check) {
    if (item.verification_status === 'deep') check.textContent = 'Глубокая проверка';
    else if (item.verification_status === 'basic') check.textContent = 'Базовая проверка';
    else check.hidden = true;
  }
  const status = $('.status', card);
  if (status) status.textContent = localizedStatus(item.status);
  const date = $('.listing__date', card);
  if (date) date.textContent = item.created_at ? `Создано: ${new Date(item.created_at).toLocaleDateString('ru-RU')}` : '';
  const moreLink = $('.listing__title a', card) || $('.listing__main', card);
  const href = destination === 'draft'
    ? `create-listing.html#${encodeURIComponent(id)}`
    : destination === 'listing' && id
      ? listingUrl(id)
      : '';
  if (moreLink && href) {
    moreLink.dataset.href = href;
    if (moreLink.matches('a')) moreLink.href = href;
  } else {
    card.classList.add('listing--not-clickable');
    delete card.dataset.href;
    if (moreLink?.matches('a')) {
      moreLink.removeAttribute('href');
      moreLink.setAttribute('aria-disabled', 'true');
      moreLink.tabIndex = -1;
    }
  }
  if (href) {
    card.dataset.href = href;
    card.addEventListener('click', (event) => {
      if (event.target.closest('button, a')) return;
      location.href = href;
    });
  }
  const favorite = $('.listing__fav', card);
  if (favorite) {
    updateIconFavorite(favorite, favoriteMode || favoriteIds().includes(String(id)));
    favorite.dataset.listingId = String(id || '');
    favorite.dataset.favoriteMode = String(favoriteMode);
    favorite.hidden = !favoriteMode;
  }
  $('.listing__menu', card)?.setAttribute('hidden', '');
  return card;
}

async function loadFavorites() {
  const container = $('.listings');
  const ids = favoriteIds();
  if (!container) return;
  const template = createListingCardTemplate();
  container.replaceChildren();
  if (!ids.length) {
    container.append(emptyState('В избранном пока нет объявлений.', 'Открыть каталог', 'catalog.html'));
    return;
  }
  try {
    const results = await Promise.all(ids.map(async (id) => {
      try {
        return { id, item: await getPublishedListing(id) };
      } catch (error) {
        if (error.status === 404) return { id, missing: true };
        throw error;
      }
    }));
    const missingIds = results.filter((result) => result.missing).map((result) => result.id);
    missingIds.forEach((id) => saveFavorite(id, false));
    const found = results.filter((result) => result.item).map((result) => result.item);
    if (!found.length) {
      container.append(emptyState('В избранном пока нет доступных объявлений.', 'Открыть каталог', 'catalog.html'));
      return;
    }
    found.forEach((item) => container.append(listingCardFrom(item, template, true)));
  } catch (error) {
    container.append(emptyState(`Не удалось загрузить избранное: ${error.message}`));
  }
}

async function loadOwnListings() {
  const container = $('.my-listings .listings') || $('.profile .listings');
  if (!container) return [];
  const template = $('.listing', container) || createListingCardTemplate();
  container.replaceChildren(emptyState('Загрузка объявлений…'));
  try {
    const result = await getListings();
    const items = asItems(result);
    container.replaceChildren();
    if (!items.length) {
      container.append(emptyState('У вас пока нет объявлений.', 'Разместить объявление', newListingUrl()));
      return [];
    }
    items.forEach((item) => {
      const status = item.status || 'draft';
      const card = listingCardFrom(
        item,
        template || document.createElement('article'),
        false,
        status === 'published' ? 'listing' : status === 'draft' ? 'draft' : null,
      );
      card.classList.remove('listing--active', 'listing--moderation', 'listing--archive');
      card.classList.add(status === 'published' ? 'listing--active' : status === 'on_moderation' || status === 'processing' ? 'listing--moderation' : 'listing--archive');
      card.dataset.status = status;
      if (status === 'draft') {
        const deleteButton = document.createElement('button');
        deleteButton.type = 'button';
        deleteButton.className = 'listing__delete-draft';
        deleteButton.textContent = 'Удалить черновик';
        deleteButton.addEventListener('click', async (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!(await confirmDialog({
            title: 'Удалить черновик?',
            message: 'Черновик и прикреплённые к нему файлы будут удалены безвозвратно.',
            confirmLabel: 'Удалить',
          }))) return;
          deleteButton.disabled = true;
          try {
            await deleteListing(item.id);
            try {
              if (localStorage.getItem(ACTIVE_DRAFT_KEY) === item.id) localStorage.removeItem(ACTIVE_DRAFT_KEY);
            } catch { /* storage may be disabled */ }
            card.remove();
            notify('Черновик удалён.');
            if (!$('[data-listing-id]', container)) {
              container.append(emptyState('У вас пока нет объявлений.', 'Разместить объявление', newListingUrl()));
            }
          } catch (error) {
            notify(error.message, 'error');
            deleteButton.disabled = false;
          }
        });
        $('.listing__aside', card)?.append(deleteButton);
      }
      if (status === 'published') {
        const editButton = document.createElement('button');
        editButton.type = 'button';
        editButton.className = 'listing__edit-active';
        editButton.textContent = 'Изменить объявление';
        editButton.addEventListener('click', async (event) => {
          event.preventDefault();
          event.stopPropagation();
          editButton.disabled = true;
          try {
            await beginEditListing(item.id);
            try { localStorage.setItem(ACTIVE_DRAFT_KEY, item.id); } catch { /* storage may be disabled */ }
            location.href = `create-listing.html#${encodeURIComponent(item.id)}`;
          } catch (error) {
            notify(error.message, 'error');
            editButton.disabled = false;
          }
        });
        const withdrawButton = document.createElement('button');
        withdrawButton.type = 'button';
        withdrawButton.className = 'listing__withdraw-active';
        withdrawButton.textContent = 'Снять с публикации';
        withdrawButton.addEventListener('click', async (event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!(await confirmDialog({
            title: 'Снять с публикации?',
            message: 'Объявление будет скрыто из каталога, и покупатели перестанут его видеть.',
            confirmLabel: 'Снять',
          }))) return;
          withdrawButton.disabled = true;
          try {
            await deleteListing(item.id);
            card.remove();
            notify('Объявление снято с публикации.');
            if (!$('[data-listing-id]', container)) {
              container.append(emptyState('У вас пока нет объявлений.', 'Разместить объявление', newListingUrl()));
            }
          } catch (error) {
            notify(error.message, 'error');
            withdrawButton.disabled = false;
          }
        });
        $('.listing__aside', card)?.append(editButton, withdrawButton);
      }
      if (['rejected', 'withdrawn', 'removed', 'blocked'].includes(status)) {
        const restoreButton = document.createElement('button');
        restoreButton.type = 'button';
        restoreButton.className = 'listing__restore-archive';
        restoreButton.textContent = 'Восстановить';
        restoreButton.addEventListener('click', async (event) => {
          event.preventDefault();
          event.stopPropagation();
          restoreButton.disabled = true;
          try {
            await restoreListing(item.id);
            try { localStorage.setItem(ACTIVE_DRAFT_KEY, item.id); } catch { /* storage may be disabled */ }
            location.href = `create-listing.html#${encodeURIComponent(item.id)}`;
          } catch (error) {
            notify(error.message, 'error');
            restoreButton.disabled = false;
          }
        });
        $('.listing__aside', card)?.append(restoreButton);
      }
      if (template && $('.listing__aside .listing__top', card)) {
        let badge = $('.status', card);
        if (!badge) {
          badge = document.createElement('span');
          badge.className = 'status';
          $('.listing__aside .listing__top', card).prepend(badge);
        }
        badge.textContent = localizedStatus(status);
      }
      if (template) container.append(card);
    });
    const inputs = $$('[name="listing-status"], [name="ads-status"]');
    const applyStatusFilter = () => {
      const checked = inputs.find((input) => input.checked);
      const filter = checked?.id || 'l-all';
      $$('.listing', container).forEach((card) => {
        const status = card.dataset.status;
        card.hidden = filter === 'l-moderation' ? !['on_moderation', 'processing'].includes(status)
          : filter === 'l-active' ? status !== 'published'
            : filter === 'l-archive' || filter === 'f-archive' ? !['rejected', 'withdrawn', 'removed', 'blocked'].includes(status)
              : filter === 'f-active' ? status !== 'published'
              : false;
      });
    };
    inputs.forEach((input) => input.addEventListener('change', applyStatusFilter));
    applyStatusFilter();
    return items;
  } catch (error) {
    const message = `Не удалось загрузить объявления: ${error.message}`;
    container.replaceChildren(error.status === 401
      ? emptyState(message, 'Войти', 'login.html')
      : emptyState(message));
    notify(error.message, 'error');
    return [];
  }
}

function registerAuthForms() {
  const loginForm = $('.login__form');
  loginForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(loginForm);
    const button = $('button[type="submit"]', loginForm);
    if (button) button.disabled = true;
    try {
      await login(String(form.get('login') || '').trim(), String(form.get('password') || ''));
      const destination = safeInternalDestination(sessionStorage.getItem('mieroventure.redirect'), 'profile.html');
      sessionStorage.removeItem('mieroventure.redirect');
      location.href = destination;
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      if (button) button.disabled = false;
    }
  });

  const registrationForm = $('.registration__form');
  registrationForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = new FormData(registrationForm);
    const password = String(values.get('password') || '');
    if (password.length < 12) return notify('Пароль должен содержать не менее 12 символов.', 'error');
    if (password !== values.get('password_confirmation')) return notify('Пароли не совпадают.', 'error');
    if (!values.get('agreement')) return notify('Подтвердите согласие с условиями.', 'error');
    try {
      await register({
        first_name: String(values.get('first_name') || '').trim(),
        last_name: String(values.get('last_name') || '').trim(),
        patronymic: String(values.get('middle_name') || '').trim() || null,
        phone: String(values.get('phone') || '').trim(),
        email: String(values.get('email') || '').trim(),
        password,
        password_confirm: String(values.get('password_confirmation') || ''),
        agree_to_terms: true,
      });
      sessionStorage.setItem('mieroventure.registration_email', String(values.get('email') || ''));
      location.href = 'email-confirmation.html';
    } catch (error) {
      notify(error.message, 'error');
    }
  });

  const verifyForm = $('.email-confirmation__form');
  verifyForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const code = String(new FormData(verifyForm).get('verification_code') || '').trim();
    try {
      await verifyEmail(code);
      notify('Почта подтверждена. Теперь войдите в аккаунт.');
      location.href = 'login.html';
    } catch (error) {
      notify(error.message, 'error');
    }
  });
  $('.email-confirmation__resend-button')?.addEventListener('click', async () => {
    try {
      await resendVerificationCode();
      notify('Если подтверждение требуется, новый код отправлен на почту.');
    } catch (error) {
      notify(error.message, 'error');
    }
  });

  const recoveryForm = $('.password-recovery__form');
  recoveryForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const resetPanel = $('.password-recovery__reset', recoveryForm);
    if (!resetPanel || resetPanel.hidden) {
      const address = String(new FormData(recoveryForm).get('login') || '').trim();
      try {
        await requestPasswordReset(address);
        resetPanel.hidden = false;
        const button = $('button[type="submit"]', recoveryForm);
        if (button) button.textContent = 'Сменить пароль';
        notify('Если адрес зарегистрирован, инструкция отправлена на почту.');
      } catch (error) {
        notify(error.message, 'error');
      }
      return;
    }
    const values = new FormData(recoveryForm);
    const password = String(values.get('new_password') || '');
    if (password !== values.get('new_password_confirm')) return notify('Пароли не совпадают.', 'error');
    try {
      await resetPassword({
        token_from_email: String(values.get('token_from_email') || '').trim(),
        new_password: password,
        new_password_confirm: String(values.get('new_password_confirm') || ''),
      });
      notify('Пароль изменён. Войдите с новым паролем.');
      location.href = 'login.html';
    } catch (error) {
      notify(error.message, 'error');
    }
  });
}

function formControls(root) {
  return root?.elements ? [...root.elements] : $$('input, select, textarea', root || document);
}

function formNumber(form, name, root = form) {
  const field = formControls(root).find((element) => element.name === name);
  if (!field || !String(field.value).trim()) return undefined;
  const value = Number(String(field.value).trim().replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(value) ? value : undefined;
}

function formValue(form, name, root = form) {
  const controls = formControls(root).filter((element) => element.name === name);
  const selected = controls.find((element) => (element.type !== 'radio' && element.type !== 'checkbox') || element.checked);
  return selected ? String(selected.value || '').trim() : '';
}

function formBoolean(form, name) {
  const value = formValue(form, name);
  return value === 'yes' ? true : value === 'no' ? false : undefined;
}

function draftFromForm(form) {
  const choice = (name) => {
    const value = formValue(form, name);
    return value && value !== 'all' ? value : undefined;
  };
  const type = choice('property_type');
  const hours = [formValue(form, 'work_from'), formValue(form, 'work_to')].filter(Boolean).join('–');
  const details = {};
  const numberAt = (root, name) => formNumber(form, name, root);
  const valueAt = (root, name) => formValue(form, name, root);
  const equipment = $$('[data-repeat="equipment"]', form).map((root, index) => {
    const name = valueAt(root, 'equipment_name[]');
    if (!name) return null;
    const condition = valueAt(root, `equipment_condition_${index + 1}`);
    const conditionMap = { excellent: 'отличное', good: 'хорошее', repair: 'требует замены/ремонта' };
    return {
      equipment_name: name,
      equipment_brand: valueAt(root, 'equipment_brand[]') || null,
      equipment_condition: conditionMap[condition] || condition || null,
      equipment_purchase_year: numberAt(root, 'equipment_year[]'),
      equipment_value: numberAt(root, 'equipment_price[]'),
    };
  }).filter(Boolean);
  const staff = $$('[data-repeat="staff"]', form).map((root) => ({
    position: valueAt(root, 'staff_position[]'),
    count: numberAt(root, 'staff_count[]'),
    salary: numberAt(root, 'staff_salary[]'),
  })).filter((item) => item.position && item.count !== undefined && item.salary !== undefined);
  const financials = $$('[data-repeat="month"]', form).map((root) => {
    const monthInput = $$('[name^="month_"]:checked', root)[0];
    if (!monthInput) return null;
    const month = String(monthInput.value).padStart(2, '0');
    const revenue = numberAt(root, 'revenue[]') ?? 0;
    const totalExpenses = numberAt(root, 'costs_total[]') ?? 0;
    return {
      month: `${new Date().getFullYear()}-${month}`,
      revenue,
      total_expenses: totalExpenses,
      utilities_expenses: numberAt(root, 'costs_utilities[]') ?? 0,
      rent_expenses: numberAt(root, 'costs_rent[]') ?? 0,
      payroll_expenses: numberAt(root, 'costs_payroll[]') ?? 0,
      purchases_expenses: numberAt(root, 'costs_purchases[]') ?? 0,
      taxes_expenses: numberAt(root, 'costs_taxes[]') ?? 0,
      marketing_expenses: numberAt(root, 'costs_marketing[]') ?? 0,
      other_expenses: numberAt(root, 'costs_other[]') ?? 0,
      net_profit: numberAt(root, 'net_profit[]') ?? revenue - totalExpenses,
    };
  }).filter(Boolean);
  const splitNumbers = (value) => value.split(/[\s,;]+/).filter(Boolean).map(Number).filter((item) => Number.isInteger(item) && item >= 1 && item <= 12);
  const licenseText = formValue(form, 'licenses');
  const contractsText = formValue(form, 'long_contracts');
  const city = formValue(form, 'city');
  const street = formValue(form, 'street');
  const house = formValue(form, 'house');
  const notes = formValue(form, 'address_notes');
  const address = [city, street, house, notes].filter(Boolean).join(', ');

  Object.assign(details, {
    business_type: choice('business_type'),
    property_type: ({ psn: 'free_purpose', production: 'production', kiosk: 'kiosk' })[type] || type || undefined,
    property_condition: choice('condition'),
    transfer_method: choice('transfer_method'),
    deal_composition: choice('deal_composition'),
    business_name: formValue(form, 'title') || undefined,
    short_description: formValue(form, 'short_description') || undefined,
    full_description: formValue(form, 'full_description') || undefined,
    sale_price: formNumber(form, 'price'),
    stock_included: formBoolean(form, 'stock_included'),
    stock_value: formNumber(form, 'stock_price'),
    country: formValue(form, 'country') || undefined,
    city: city || undefined,
    street: street || undefined,
    house: house || undefined,
    query: address || undefined,
    area_sqm: formNumber(form, 'area'),
    floor_number: formNumber(form, 'floor'),
    has_separate_entrance: formBoolean(form, 'separate_entrance'),
    parking_spaces: formNumber(form, 'parking'),
    ceiling_height: formNumber(form, 'ceiling_height'),
    equipment_list: equipment,
    staff_count: formNumber(form, 'staff_total'),
    staff_details: staff,
    working_hours: hours || undefined,
    business_age_months: formNumber(form, 'business_age'),
    has_licenses: licenseText ? true : undefined,
    has_contracts: contractsText ? true : undefined,
    sale_reason: formValue(form, 'sale_reason') || undefined,
    stay_as_consultant_months: formNumber(form, 'support_months'),
    video_url: formValue(form, 'video_url') || undefined,
    monthly_financials: financials,
    average_check: formNumber(form, 'avg_check'),
    monthly_orders: formNumber(form, 'orders_per_month'),
    monthly_clients_unique: formNumber(form, 'unique_clients'),
    cost_structure: formValue(form, 'cost_items').split(/[\n,;]+/).map((item) => item.trim()).filter(Boolean),
    seasonality_months: splitNumbers(formValue(form, 'peak_months')),
    peak_hours: formValue(form, 'peak_hours') ? [formValue(form, 'peak_hours')] : [],
    supplier_contracts: formBoolean(form, 'good_contracts'),
    supplier_details: formValue(form, 'supplier_terms') || undefined,
    debts_receivable: formNumber(form, 'receivables'),
    debts_payable: formNumber(form, 'payables'),
    legal_claims: formBoolean(form, 'lawsuits'),
    legal_claims_details: formValue(form, 'lawsuits_description') || undefined,
    equipment_lease: formBoolean(form, 'leased_equipment'),
    monthly_loan_payments: formNumber(form, 'monthly_payments'),
    customer_base_size: formNumber(form, 'client_base'),
    repeat_customer_rate: formNumber(form, 'regular_share') === undefined ? undefined : formNumber(form, 'regular_share') / 100,
    seller_status: formValue(form, 'seller_status') || undefined,
    seller_name: formValue(form, 'seller_name') || undefined,
    seller_phone: formValue(form, 'seller_phone') || undefined,
    seller_email: formValue(form, 'seller_email') || undefined,
    seller_inn: formValue(form, 'seller_inn') || undefined,
    seller_ogrnip: formValue(form, 'seller_ogrnip') || undefined,
  });
  return Object.fromEntries(Object.entries(details).map(([key, value]) => [key, value === undefined ? null : value]));
}

const uploadFields = {
  fire_plan: 'evacuation_plan_doc',
  fire_declaration: 'fire_declaration_doc',
  fire_contract: 'fire_service_contract_doc',
  sanitary_conclusion: 'san_epid_conclusion',
  floor_plan: 'floor_plan_image',
  doc_npd: 'income_statement_doc',
  doc_tax: 'tax_certificate_doc',
  doc_lease: 'lease_agreement_doc',
  doc_property: 'ownership_doc',
  doc_passport: 'passport_copy_doc',
  photo_main: 'main_photo',
  photos_extra: 'photos',
};

async function uploadSelectedFiles(form, listingId) {
  for (const [inputName, apiField] of Object.entries(uploadFields)) {
    const inputs = formControls(form).filter((element) => element.name === inputName);
    for (const input of inputs) {
      if (!input.files?.length) continue;
      const uploadedFiles = new Set(JSON.parse(input.dataset.uploadedFiles || '[]'));
      for (const file of [...input.files]) {
        const fingerprint = `${file.name}\u0000${file.size}\u0000${file.lastModified}\u0000${file.type}`;
        if (uploadedFiles.has(fingerprint)) continue;
        await uploadListingFile(listingId, apiField, file);
        uploadedFiles.add(fingerprint);
        input.dataset.uploadedFiles = JSON.stringify([...uploadedFiles]);
        const allUploaded = JSON.parse(form.dataset.uploadedFiles || '{}');
        const uploadedNames = new Set(allUploaded[apiField] || []);
        uploadedNames.add(file.name);
        allUploaded[apiField] = [...uploadedNames];
        form.dataset.uploadedFiles = JSON.stringify(allUploaded);
        if (apiField === 'photos') {
          form.dataset.uploadedPhotos = String(Number(form.dataset.uploadedPhotos || 0) + 1);
          const row = input.closest('.photos-upload__slot');
          if (row) {
            const label = $('.upload__text', row);
            if (label) label.textContent = `Загружено: ${file.name}`;
            row.classList.remove('photos-upload__slot');
            row.classList.add('photos-upload__existing');
            row.dataset.photoIndex = String(Number(form.dataset.uploadedPhotos) - 1);
            addPhotoReplaceControl(row, Number(row.dataset.photoIndex), form);
            input.remove();
            if (label) {
              label.dataset.photoFilename = '';
              row.dataset.photoFilename = file.name;
            }
          }
          syncPhotoUploadSlots(form);
        } else if (apiField === 'main_photo') {
          input.dataset.fileAlreadyUploaded = 'true';
          form.dataset.hasMainPhoto = 'true';
        }
        input.dataset.uploaded = 'true';
        const label = input.isConnected ? $('.upload__text', input.closest('.upload')) : null;
        if (label) label.textContent = `Загружено: ${file.name}`;
      }
    }
  }
}

function addPhotoReplaceControl(row, index, form) {
  let replace = $('[data-replace-photo]', row);
  if (replace) return replace;
  replace = document.createElement('button');
  replace.type = 'button';
  replace.className = 'photos-upload__replace';
  replace.dataset.replacePhoto = '';
  replace.dataset.photoIndex = String(index);
  replace.textContent = 'Заменить';
  replace.setAttribute('aria-label', `Заменить фотографию ${index + 1}`);
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/jpeg,image/png,image/webp';
  input.className = 'visually-hidden';
  input.dataset.replacePhotoInput = '';
  input.dataset.photoIndex = String(index);
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    replace.disabled = true;
    try {
      const listingId = await ensureActiveListingDraft(form);
      await replaceListingPhoto(listingId, index, file);
      const oldLabel = $('[data-photo-filename]', row);
      if (oldLabel) oldLabel.textContent = `Загружено: ${file.name}`;
      row.dataset.photoFilename = file.name;
      notify('Фотография заменена.');
    } catch (error) {
      notify(`Не удалось заменить фотографию: ${error.message}. Старая фотография сохранена.`, 'error');
    } finally {
      replace.disabled = false;
      input.value = '';
    }
  });
  replace.addEventListener('click', () => input.click());
  row.append(replace, input);
  return replace;
}

function restoreUploadedPhotos(form) {
  $$('.photos-upload__existing', form).forEach((row) => {
    const index = Number(row.dataset.photoIndex || 0);
    const label = $('[data-photo-filename]', row);
    if (label && row.dataset.photoFilename) label.textContent = `Загружено: ${row.dataset.photoFilename}`;
    addPhotoReplaceControl(row, index, form);
  });
}

async function ensureActiveListingDraft(form) {
  const active = listingIdFromHash();
  if (active) return active;
  try {
    const saved = localStorage.getItem(ACTIVE_DRAFT_KEY);
    if (saved) return saved;
  } catch { /* Continue with a local form snapshot. */ }
  const draft = await createListing(draftFromForm(form));
  if (!draft.id) throw new Error('Черновик не получил идентификатор от сервера.');
  try { localStorage.setItem(ACTIVE_DRAFT_KEY, draft.id); } catch { /* optional local persistence */ }
  return draft.id;
}

async function persistListingDraft(form, listingId) {
  const payload = draftFromForm(form);
  const listing = listingId ? await updateListing(listingId, payload) : await createListing(payload);
  const id = listing.id || listingId;
  if (!id) throw new Error('Черновик не получил идентификатор от сервера.');
  try { localStorage.setItem(ACTIVE_DRAFT_KEY, id); } catch { /* local snapshot still supports recovery */ }
  saveLocalDraftSnapshot(form, id);
  if (!listingId) {
    try { localStorage.removeItem(listingDraftStorageKey()); } catch { /* optional browser storage */ }
  }
  return id;
}

function listingDraftStorageKey(id = '') {
  return `mieroventure.listing-draft.${id || 'pending'}`;
}

function saveLocalDraftSnapshot(form, id = '') {
  const values = [];
  const repeatMap = new Map();
  for (const field of formControls(form)) {
    if (!field.name || field.type === 'file' || field.disabled) continue;
    const repeatRoot = field.closest('[data-repeat]');
    if (repeatRoot) {
      const group = repeatRoot.dataset.repeat;
      if (!repeatMap.has(repeatRoot)) repeatMap.set(repeatRoot, { group, values: [] });
      repeatMap.get(repeatRoot).values.push({
        name: field.name,
        type: field.type,
        value: field.value,
        checked: field.type === 'radio' || field.type === 'checkbox' ? field.checked : undefined,
      });
      continue;
    }
    values.push({
      name: field.name,
      type: field.type,
      value: field.value,
      checked: field.type === 'radio' || field.type === 'checkbox' ? field.checked : undefined,
    });
  }
  try {
    localStorage.setItem(listingDraftStorageKey(id), JSON.stringify({ values, repeats: [...repeatMap.values()], savedAt: Date.now() }));
  } catch { /* The server draft remains the durable copy if browser storage is unavailable. */ }
}

function restoreLocalDraftSnapshot(form, id = '') {
  let snapshot;
  try {
    snapshot = JSON.parse(localStorage.getItem(listingDraftStorageKey(id)) || 'null');
    if (!snapshot && id) snapshot = JSON.parse(localStorage.getItem(listingDraftStorageKey()) || 'null');
  } catch { return; }
  if (!Array.isArray(snapshot?.values)) return;
  const savedValues = snapshot.values;
  const repeatGroups = [
    { group: 'equipment', name: 'equipment_name[]' },
    { group: 'staff', name: 'staff_position[]' },
    { group: 'month', name: null },
  ];
  repeatGroups.forEach(({ group, name }) => {
    const repeatSnapshots = snapshot.repeats?.filter((entry) => entry.group === group) || [];
    const wanted = repeatSnapshots.length || (name
      ? savedValues.filter((entry) => entry.name === name && String(entry.value || '').trim()).length
      : new Set(savedValues.filter((entry) => /^month_\d+$/.test(entry.name) && entry.checked).map((entry) => entry.name)).size);
    while ($$(`[data-repeat="${group}"]`, form).length < wanted) $(`[data-add="${group}"]`, form)?.click();
  });
  const occurrence = new Map();
  for (const saved of savedValues) {
    const matches = formControls(form).filter((field) => field.name === saved.name && field.type === saved.type);
    const isChoice = saved.type === 'radio' || saved.type === 'checkbox';
    const field = isChoice
      ? matches.find((candidate) => candidate.value === saved.value)
      : matches[occurrence.get(saved.name) || 0];
    if (!isChoice) occurrence.set(saved.name, (occurrence.get(saved.name) || 0) + 1);
    if (!field) continue;
    if (field.type === 'radio' || field.type === 'checkbox') field.checked = Boolean(saved.checked);
    else field.value = saved.value ?? '';
  }
  const repeatIndexes = new Map();
  for (const repeat of snapshot.repeats || []) {
    const roots = $$(`[data-repeat="${repeat.group}"]`, form);
    const index = repeatIndexes.get(repeat.group) || 0;
    const root = roots[index];
    repeatIndexes.set(repeat.group, index + 1);
    if (!root) continue;
    const occurrence = new Map();
    for (const saved of repeat.values || []) {
      const matches = formControls(root).filter((field) => field.name === saved.name && field.type === saved.type);
      const isChoice = saved.type === 'radio' || saved.type === 'checkbox';
      const field = isChoice ? matches.find((candidate) => candidate.value === saved.value) : matches[occurrence.get(saved.name) || 0];
      if (!isChoice) occurrence.set(saved.name, (occurrence.get(saved.name) || 0) + 1);
      if (!field) continue;
      if (isChoice) field.checked = Boolean(saved.checked);
      else field.value = saved.value ?? '';
    }
  }
  updateListingDropdownLabels(form);
  form.dispatchEvent(new Event('draft:restored'));
}

function updateListingDropdownLabels(form) {
  $$('.dropdown--field', form).forEach((dropdown) => {
    const value = $('.dropdown__value', dropdown);
    if (!value) return;
    value.dataset.placeholder ||= value.textContent.trim();
    const checked = $('.option__input:checked:not([value="all"])', dropdown);
    value.textContent = checked?.closest('.option')?.lastElementChild?.textContent.trim() || value.dataset.placeholder;
  });
}

function restoreUploadedFileLabels(form) {
  const files = form.dataset.uploadedFiles ? JSON.parse(form.dataset.uploadedFiles) : {};
  Object.entries(files).forEach(([field, fileNames]) => {
    if (field === 'photos') return;
    const input = formControls(form).find((control) => uploadFields[control.name] === field);
    const label = input && $('.upload__text', input.closest('.upload'));
    if (label && fileNames.length) label.textContent = `Загружено: ${fileNames.join(', ')}`;
  });
}

function showListingFieldError(form, name, message) {
  const fields = formControls(form).filter((field) => field.name === name);
  fields.forEach((field) => field.setAttribute('aria-invalid', 'true'));
  const host = name === 'photos_extra'
    ? $('[data-photo-slots]', form)
    : fields[0]?.closest('.field, .upload-row, .yn') || fields[0]?.parentElement;
  if (!host) return;
  let error = $('.field-error', host);
  if (!error) {
    error = document.createElement('span');
    error.className = 'field-error';
    error.setAttribute('role', 'alert');
    host.append(error);
  }
  error.textContent = message;
}

function clearListingFieldError(form, name) {
  formControls(form).filter((field) => field.name === name).forEach((field) => field.removeAttribute('aria-invalid'));
  const fields = formControls(form).filter((field) => field.name === name);
  const host = name === 'photos_extra'
    ? $('[data-photo-slots]', form)
    : fields[0]?.closest('.field, .upload-row, .yn') || fields[0]?.parentElement;
  $('.field-error', host)?.remove();
}

function validateListingStep(form, step, { all = false } = {}) {
  const steps = all ? $$('.step', form) : [step];
  steps.forEach((current) => $$('.field-error', current).forEach((error) => error.remove()));
  steps.forEach((current) => {
    formControls(current).forEach((field) => field.removeAttribute('aria-invalid'));
    $$('.dropdown--field', current).forEach((dropdown) => {
      dropdown.querySelector('.field-error')?.remove();
      dropdown.querySelectorAll('.option__input').forEach((input) => input.removeAttribute('aria-invalid'));
    });
  });
  const errors = [];
  const requireValue = (name, message) => {
    if (!formValue(form, name) || formValue(form, name) === 'all') errors.push({ name, message });
  };
  const currentId = step?.id;
  if (all || currentId === 'step-1') {
    requireValue('business_type', 'Выберите тип бизнеса.');
    requireValue('property_type', 'Выберите тип коммерческой недвижимости.');
    requireValue('transfer_method', 'Выберите способ передачи бизнеса.');
    requireValue('deal_composition', 'Выберите состав сделки.');
    requireValue('title', 'Укажите название бизнеса.');
    requireValue('short_description', 'Добавьте краткое описание бизнеса.');
    const price = formNumber(form, 'price');
    if (price === undefined || price <= 0) errors.push({ name: 'price', message: 'Укажите цену больше нуля.' });
  }
  if (all || currentId === 'step-2') {
    requireValue('country', 'Укажите страну.');
    requireValue('city', 'Укажите город.');
  }
  if (all || currentId === 'step-7') {
    const selected = $$('input[name="photos_extra"]', form)
      .reduce((count, input) => {
        const uploadedFiles = new Set(JSON.parse(input.dataset.uploadedFiles || '[]'));
        return count + [...(input.files || [])].filter((file) => !uploadedFiles.has(`${file.name}\u0000${file.size}\u0000${file.lastModified}\u0000${file.type}`)).length;
      }, 0);
    const uploaded = Number(form.dataset.uploadedPhotos || 0);
    const hasMainPhoto = form.dataset.hasMainPhoto === 'true'
      || Boolean($('input[name="photo_main"]', form)?.files?.length);
    if (!hasMainPhoto) errors.push({ name: 'photo_main', message: 'Загрузите главную фотографию бизнеса.' });
    if (uploaded + selected < 5) errors.push({ name: 'photos_extra', message: `Загрузите ещё ${5 - uploaded - selected} дополнительных фото (минимум 5).` });
    if (uploaded + selected > 10) errors.push({ name: 'photos_extra', message: 'Можно загрузить не больше 10 дополнительных фото.' });
  }
  if (all || currentId === 'step-9') requireValue('seller_status', 'Выберите статус продавца.');
  const numericRules = {
    price: { min: 0.01, message: 'Цена должна быть больше нуля.' },
    stock_price: { min: 0, message: 'Стоимость остатка не может быть отрицательной.' },
    area: { min: Number.MIN_VALUE, message: 'Площадь должна быть больше нуля.' },
    floor: { integer: true, message: 'Номер этажа должен быть целым числом.' },
    ceiling_height: { min: Number.MIN_VALUE, message: 'Высота потолков должна быть больше нуля.' },
    parking: { min: 0, integer: true, message: 'Количество парковочных мест должно быть целым неотрицательным числом.' },
    staff_total: { min: 0, integer: true, message: 'Количество сотрудников должно быть целым неотрицательным числом.' },
    business_age: { min: 0, integer: true, message: 'Возраст бизнеса должен быть целым неотрицательным числом.' },
    support_months: { min: 0, integer: true, message: 'Срок сопровождения должен быть целым неотрицательным числом.' },
    avg_check: { min: 0, message: 'Средний чек не может быть отрицательным.' },
    orders_per_month: { min: 0, integer: true, message: 'Число заказов должно быть целым неотрицательным числом.' },
    unique_clients: { min: 0, integer: true, message: 'Число клиентов должно быть целым неотрицательным числом.' },
    monthly_payments: { min: 0, message: 'Платёж не может быть отрицательным.' },
    client_base: { min: 0, integer: true, message: 'Размер базы должен быть целым неотрицательным числом.' },
    regular_share: { min: 0, max: 100, message: 'Доля постоянных клиентов должна быть от 0 до 100%.' },
    receivables: { min: 0, message: 'Дебиторская задолженность не может быть отрицательной.' },
    payables: { min: 0, message: 'Кредиторская задолженность не может быть отрицательной.' },
    'equipment_year[]': { min: 1900, max: 2100, integer: true, message: 'Год покупки должен быть от 1900 до 2100.' },
    'equipment_price[]': { min: 0, message: 'Стоимость оборудования не может быть отрицательной.' },
    'staff_count[]': { min: 0, integer: true, message: 'Количество сотрудников должно быть целым неотрицательным числом.' },
    'staff_salary[]': { min: 0, message: 'Зарплата не может быть отрицательной.' },
    'revenue[]': { min: 0, message: 'Выручка не может быть отрицательной.' },
    'costs_total[]': { min: 0, message: 'Расходы не могут быть отрицательными.' },
    'costs_utilities[]': { min: 0, message: 'Расходы на ЖКХ не могут быть отрицательными.' },
    'costs_rent[]': { min: 0, message: 'Аренда не может быть отрицательной.' },
    'costs_payroll[]': { min: 0, message: 'ФОТ не может быть отрицательным.' },
    'costs_purchases[]': { min: 0, message: 'Закупки не могут быть отрицательными.' },
    'costs_taxes[]': { min: 0, message: 'Налоги не могут быть отрицательными.' },
    'costs_marketing[]': { min: 0, message: 'Маркетинг не может быть отрицательным.' },
    'costs_other[]': { min: 0, message: 'Расходы не могут быть отрицательными.' },
  };
  for (const current of steps) {
    for (const field of formControls(current)) {
      const rule = numericRules[field.name];
      const value = String(field.value || '').trim();
      if (!rule || !value) continue;
      const number = Number(value.replace(/\s/g, '').replace(',', '.'));
      if (!Number.isFinite(number) || (rule.min !== undefined && number < rule.min)
        || (rule.max !== undefined && number > rule.max) || (rule.integer && !Number.isInteger(number))) {
        errors.push({ name: field.name, message: rule.message });
      }
    }
  }
  const email = formValue(form, 'seller_email');
  if ((all || currentId === 'step-9') && email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.push({ name: 'seller_email', message: 'Проверьте формат электронной почты.' });
  }
  const inn = formValue(form, 'seller_inn');
  if ((all || currentId === 'step-9') && inn && !/^(?:\d{10}|\d{12})$/.test(inn)) {
    errors.push({ name: 'seller_inn', message: 'ИНН должен содержать 10 или 12 цифр.' });
  }
  const ogrnip = formValue(form, 'seller_ogrnip');
  if ((all || currentId === 'step-9') && ogrnip && !/^\d{15}$/.test(ogrnip)) {
    errors.push({ name: 'seller_ogrnip', message: 'ОГРНИП должен содержать 15 цифр.' });
  }
  errors.forEach(({ name, message }) => showListingFieldError(form, name, message));
  return errors;
}

function addPhotoUploadSlot(form) {
  const slots = $('[data-photo-slots]', form);
  const currentSlots = $$('.photos-upload__slot', slots);
  const uploaded = Number(form.dataset.uploadedPhotos || 0);
  if (!slots || uploaded + currentSlots.length >= 10) return;
  const index = currentSlots.length + 1;
  const row = document.createElement('label');
  row.className = 'upload-row photos-upload__slot';
  const fieldLabel = document.createElement('span');
  fieldLabel.className = 'field__label';
  fieldLabel.textContent = `Фотография ${uploaded + index}`;
  const upload = document.createElement('span');
  upload.className = 'upload';
  const input = document.createElement('input');
  input.className = 'upload__input visually-hidden';
  input.type = 'file';
  input.name = 'photos_extra';
  input.accept = 'image/*';
  const text = document.createElement('span');
  text.className = 'upload__text';
  text.textContent = 'Загрузить файл';
  const icon = document.createElement('span');
  icon.className = 'icon icon--16';
  icon.setAttribute('aria-hidden', 'true');
  const image = document.createElement('img');
  image.src = '/assets/icons/download.svg';
  image.alt = '';
  image.setAttribute('aria-hidden', 'true');
  icon.append(image);
  upload.append(input, text, icon);
  row.append(fieldLabel, upload);
  slots.append(row);
  const addButton = $('[data-add-photo]', form);
  if (addButton) addButton.disabled = uploaded + $$('.photos-upload__slot', slots).length >= 10;
}

function syncPhotoUploadSlots(form) {
  const existing = Number(form.dataset.uploadedPhotos || 0);
  const slots = $$('.photos-upload__slot', form).length;
  const addButton = $('[data-add-photo]', form);
  if (addButton) addButton.disabled = existing >= 10 || slots >= 10;
}

function bindRepeaters(form) {
  for (const kind of ['equipment', 'staff', 'month']) {
    const button = $(`[data-add="${kind}"]`, form);
    const roots = () => $$(`[data-repeat="${kind}"]`, form);
    roots().forEach((root, index) => {
      const prefix = kind === 'month' ? 'month_' : kind === 'equipment' ? 'equipment_condition_' : null;
      if (prefix) $$(`input[name^="${prefix}"]`, root).forEach((input) => { input.name = `${prefix}${index + 1}`; });
    });
    button?.addEventListener('click', () => {
      const current = roots();
      const copy = current.at(-1)?.cloneNode(true);
      if (!copy) return;
      const index = current.length + 1;
      copy.querySelectorAll('input, textarea, select').forEach((field) => {
        if (field.type === 'radio' || field.type === 'checkbox') field.checked = false;
        else if (field.type !== 'file') field.value = '';
        if (kind === 'month' && field.name.startsWith('month_')) field.name = `month_${index}`;
        if (kind === 'equipment' && field.name.startsWith('equipment_condition_')) field.name = `equipment_condition_${index}`;
      });
      copy.querySelectorAll('.dropdown__value').forEach((value) => { value.textContent = 'Выберите из списка'; });
      current.at(-1).after(copy);
    });
  }
}

function fillRepeatedField(root, name, value, radioValue) {
  const fields = formControls(root).filter((field) => field.name === name);
  if (!fields.length || value === undefined || value === null) return;
  if (fields[0].type === 'radio' || fields[0].type === 'checkbox') {
    const expected = radioValue ?? String(value);
    const selected = fields.find((field) => String(field.value) === expected);
    if (selected) selected.checked = true;
    return;
  }
  if (fields[0].type !== 'file') fields[0].value = Array.isArray(value) ? value.join(', ') : String(value);
}

function hydrateListingDraft(form, item) {
  const names = {
    business_name: 'title', short_description: 'short_description', full_description: 'full_description',
    sale_price: 'price', stock_value: 'stock_price', country: 'country', city: 'city', street: 'street', house: 'house',
    area_sqm: 'area', floor_number: 'floor', ceiling_height: 'ceiling_height', parking_spaces: 'parking',
    business_age_months: 'business_age', sale_reason: 'sale_reason', stay_as_consultant_months: 'support_months',
    seller_name: 'seller_name', seller_phone: 'seller_phone', seller_email: 'seller_email', seller_inn: 'seller_inn', seller_ogrnip: 'seller_ogrnip',
    video_url: 'video_url', average_check: 'avg_check', monthly_orders: 'orders_per_month',
    monthly_clients_unique: 'unique_clients', supplier_details: 'supplier_terms', debts_receivable: 'receivables',
    debts_payable: 'payables', legal_claims_details: 'lawsuits_description', monthly_loan_payments: 'monthly_payments',
    customer_base_size: 'client_base',
  };
  Object.entries(names).forEach(([key, name]) => fillRepeatedField(form, name, item[key]));
  const boolFields = {
    stock_included: 'stock_included', has_separate_entrance: 'separate_entrance', supplier_contracts: 'good_contracts',
    legal_claims: 'lawsuits', equipment_lease: 'leased_equipment',
  };
  Object.entries(boolFields).forEach(([key, name]) => {
    if (item[key] !== null && item[key] !== undefined) fillRepeatedField(form, name, item[key], item[key] ? 'yes' : 'no');
  });
  const choiceValues = {
    business_type: item.business_type,
    transfer_method: item.transfer_method,
    deal_composition: item.deal_composition,
    seller_status: item.seller_status,
    condition: item.property_condition,
    property_type: ({ free_purpose: 'psn', production: 'production', kiosk: 'kiosk' })[item.property_type] || item.property_type,
  };
  Object.entries(choiceValues).forEach(([name, value]) => {
    const field = formControls(form).find((control) => control.name === name && String(control.value) === String(value));
    if (field && (field.type === 'radio' || field.type === 'checkbox')) field.checked = true;
    else if (field) field.value = value;
  });
  fillRepeatedField(form, 'regular_share', item.repeat_customer_rate === null || item.repeat_customer_rate === undefined ? undefined : Math.round(item.repeat_customer_rate * 100));
  fillRepeatedField(form, 'cost_items', item.cost_structure);
  fillRepeatedField(form, 'peak_months', item.seasonality_months);
  fillRepeatedField(form, 'peak_hours', item.peak_hours);

  const equipment = item.equipment_list || [];
  while ($$('[data-repeat="equipment"]', form).length < equipment.length) $('[data-add="equipment"]', form)?.click();
  $$('[data-repeat="equipment"]', form).forEach((root, index) => {
    const entry = equipment[index];
    if (!entry) return;
    fillRepeatedField(root, 'equipment_name[]', entry.equipment_name);
    fillRepeatedField(root, 'equipment_brand[]', entry.equipment_brand);
    fillRepeatedField(root, 'equipment_year[]', entry.equipment_purchase_year);
    fillRepeatedField(root, 'equipment_price[]', entry.equipment_value);
    const condition = ({ 'отличное': 'excellent', 'хорошее': 'good', 'требует замены/ремонта': 'repair' })[entry.equipment_condition] || entry.equipment_condition;
    fillRepeatedField(root, `equipment_condition_${index + 1}`, condition);
  });
  const staff = item.staff_details || [];
  while ($$('[data-repeat="staff"]', form).length < staff.length) $('[data-add="staff"]', form)?.click();
  $$('[data-repeat="staff"]', form).forEach((root, index) => {
    const entry = staff[index];
    if (!entry) return;
    fillRepeatedField(root, 'staff_position[]', entry.position);
    fillRepeatedField(root, 'staff_count[]', entry.count);
    fillRepeatedField(root, 'staff_salary[]', entry.salary);
  });
  const financeNames = {
    revenue: 'revenue[]', total_expenses: 'costs_total[]', utilities_expenses: 'costs_utilities[]',
    rent_expenses: 'costs_rent[]', payroll_expenses: 'costs_payroll[]', purchases_expenses: 'costs_purchases[]',
    taxes_expenses: 'costs_taxes[]', marketing_expenses: 'costs_marketing[]', other_expenses: 'costs_other[]', net_profit: 'net_profit[]',
  };
  const finances = item.monthly_financials || [];
  while ($$('[data-repeat="month"]', form).length < finances.length) $('[data-add="month"]', form)?.click();
  $$('[data-repeat="month"]', form).forEach((root, index) => {
    const entry = finances[index];
    if (!entry) return;
    fillRepeatedField(root, `month_${index + 1}`, Number(String(entry.month).slice(-2)));
    Object.entries(financeNames).forEach(([key, name]) => fillRepeatedField(root, name, entry[key]));
  });
}

function bindCreateListing() {
  const form = $('.wizard__form');
  if (!form) return;
  bindRepeaters(form);
  if (location.hash.startsWith('#edit-')) {
    const editId = location.hash.slice('#edit-'.length);
    if (/^[0-9a-f-]{36}$/i.test(editId)) location.replace(`create-listing.html#${editId}`);
  }
  let saving = false;
  let saveTimer = 0;
  let serverSaveTimer = 0;
  let draftCreationPromise = null;
  let draftSaveQueue = Promise.resolve();
  let fileUploadQueue = Promise.resolve();
  let fileUploadError = null;
  let lastAutosaveWarning = 0;
  const ensureDraftId = async () => {
    if (existingId) return existingId;
    if (!draftCreationPromise) {
      draftCreationPromise = createListing(draftFromForm(form))
        .then((listing) => {
          const id = listing.id;
          if (!id) throw new Error('Черновик не получил идентификатор от сервера.');
          existingId = id;
          try { localStorage.setItem(ACTIVE_DRAFT_KEY, id); } catch { /* browser snapshot remains available */ }
          saveLocalDraftSnapshot(form, id);
          return id;
        })
        .finally(() => { draftCreationPromise = null; });
    }
    return draftCreationPromise;
  };
  const queueServerDraftSave = (silent = true) => {
    clearTimeout(serverSaveTimer);
    serverSaveTimer = window.setTimeout(() => {
      if (form.dataset.draftLoading || saving) return;
      draftSaveQueue = draftSaveQueue
        .then(async () => {
          await fileUploadQueue;
          const id = await ensureDraftId();
          await updateListing(id, draftFromForm(form));
          saveLocalDraftSnapshot(form, id);
        })
        .catch((error) => {
          saveLocalDraftSnapshot(form, existingId);
        const now = Date.now();
        if (!silent || now - lastAutosaveWarning > 15000) {
          lastAutosaveWarning = now;
          notify(`Черновик не удалось сохранить на сервере; сохранена копия в браузере. ${error.message}`, 'error');
        }
        });
    }, 900);
  };
  const flushServerDraftSave = async () => {
    clearTimeout(serverSaveTimer);
    await draftSaveQueue;
    await fileUploadQueue;
    if (fileUploadError) throw fileUploadError;
    if (form.dataset.draftLoading) return existingId;
    const id = await ensureDraftId();
    await updateListing(id, draftFromForm(form));
    saveLocalDraftSnapshot(form, id);
    return id;
  };
  const debounceSnapshot = () => {
    clearTimeout(saveTimer);
    saveLocalDraftSnapshot(form, existingId);
    saveTimer = window.setTimeout(() => saveLocalDraftSnapshot(form, existingId), 180);
    queueServerDraftSave(true);
  };
  const steps = $$('.step', form);
  const refreshFileLabel = (input) => {
    const upload = input.closest('.upload');
    const label = upload && $('.upload__text', upload);
    if (!label) return;
    const names = [...(input.files || [])].map((file) => file.name);
    const uploaded = new Set(JSON.parse(input.dataset.uploadedFiles || '[]'));
    const remaining = [...(input.files || [])].filter((file) => !uploaded.has(`${file.name}\u0000${file.size}\u0000${file.lastModified}\u0000${file.type}`));
    label.textContent = remaining.length
      ? (remaining.length === 1 ? remaining[0].name : `Файлов к загрузке: ${remaining.length}`)
      : names.length ? `Загружено: ${names.join(', ')}` : 'Загрузить файл';
  };
  const restorePersistedUploadLabels = () => {
    const saved = JSON.parse(form.dataset.uploadedFiles || '{}');
    Object.entries(saved).forEach(([apiField, names]) => {
      const inputName = Object.keys(uploadFields).find((key) => uploadFields[key] === apiField);
      const input = inputName && formControls(form).find((field) => field.name === inputName);
      const label = input && $('.upload__text', input.closest('.upload'));
      if (label && apiField !== 'photos' && names.length) label.textContent = `Загружено: ${names.join(', ')}`;
    });
  };
  let existingId = listingIdFromHash();
  const explicitlyNew = isNewListingRoute();
  if (explicitlyNew) {
    existingId = '';
    try { localStorage.removeItem(ACTIVE_DRAFT_KEY); } catch { /* storage may be disabled */ }
  }
  if (!existingId && !explicitlyNew) {
    try { existingId = localStorage.getItem(ACTIVE_DRAFT_KEY) || ''; } catch { /* storage may be disabled */ }
  }
  if (existingId) form.dataset.draftLoading = 'true';
  else if (!explicitlyNew) restoreLocalDraftSnapshot(form);
  for (let index = 0; index < 5; index += 1) addPhotoUploadSlot(form);
  syncPhotoUploadSlots(form);
  $('[data-add-photo]', form)?.addEventListener('click', () => {
    if (Number(form.dataset.uploadedPhotos || 0) + $$('.photos-upload__slot', form).length >= 10) return;
    addPhotoUploadSlot(form);
    syncPhotoUploadSlots(form);
  });
  if (existingId) {
    getListing(existingId).then((item) => {
      form.dataset.hasMainPhoto = String(Boolean(item.files?.main_photo));
      form.dataset.uploadedPhotos = String(item.files?.photos?.length || 0);
      const uploadedFileNames = {
        photos: (item.files?.photos || []).map((url) => decodeURIComponent(String(url).split('/').pop() || 'фото')),
      };
      const documentNames = {
        evacuation_plan_doc: 'fire_plan', fire_declaration_doc: 'fire_declaration',
        fire_service_contract_doc: 'fire_contract', san_epid_conclusion: 'sanitary_conclusion',
        floor_plan_image: 'floor_plan', income_statement_doc: 'doc_npd', tax_certificate_doc: 'doc_tax',
        lease_agreement_doc: 'doc_lease', ownership_doc: 'doc_property', passport_copy_doc: 'doc_passport',
      };
      Object.entries(documentNames).forEach(([apiField, inputName]) => {
        if (item.document_fields?.includes(apiField)) uploadedFileNames[apiField] = [inputName];
      });
      if (item.files?.main_photo) uploadedFileNames.main_photo = ['Главная фотография'];
      form.dataset.uploadedFiles = JSON.stringify(uploadedFileNames);
      restorePersistedUploadLabels();
      if (item.files?.main_photo) {
        const mainInput = $('input[name="photo_main"]', form);
        mainInput.dataset.fileAlreadyUploaded = 'true';
        mainInput.dataset.uploaded = 'true';
        mainInput.disabled = false;
      }
      if (item.files?.main_photo) $('input[name="photo_main"]', form).dataset.fileAlreadyUploaded = 'true';
      hydrateListingDraft(form, item);
      updateListingDropdownLabels(form);
      const uploadedPhotos = item.files?.photos || [];
      $('[data-photo-slots]', form)?.replaceChildren();
      uploadedPhotos.forEach((url, index) => {
        const row = document.createElement('div');
        row.className = 'upload-row photos-upload__existing';
        row.dataset.photoIndex = String(index);
        row.dataset.photoFilename = decodeURIComponent(String(url).split('/').pop() || 'фото');
        const fieldLabel = document.createElement('span');
        fieldLabel.className = 'field__label';
        fieldLabel.textContent = `Фото ${index + 1}`;
        const upload = document.createElement('span');
        upload.className = 'upload upload--existing';
        const label = document.createElement('span');
        label.className = 'upload__text';
        label.dataset.photoFilename = '';
        label.textContent = `Загружено: ${row.dataset.photoFilename}`;
        upload.append(label);
        row.append(fieldLabel, upload);
        addPhotoReplaceControl(row, index, form);
        $('[data-photo-slots]', form)?.append(row);
      });
      for (let index = 0; index < Math.min(5, 10 - uploadedPhotos.length); index += 1) addPhotoUploadSlot(form);
      syncPhotoUploadSlots(form);
      restoreLocalDraftSnapshot(form, existingId);
      restoreUploadedFileLabels(form);
      restoreUploadedPhotos(form);
      delete form.dataset.draftLoading;
      notify('Черновик загружен. Измените данные и отправьте объявление.');
    }).catch((error) => {
      restoreLocalDraftSnapshot(form, existingId);
      updateListingDropdownLabels(form);
      restorePersistedUploadLabels();
      try {
        if (error.status === 404 && localStorage.getItem(ACTIVE_DRAFT_KEY) === existingId) {
          localStorage.removeItem(ACTIVE_DRAFT_KEY);
        }
      } catch { /* storage may be disabled */ }
      if (error.status === 404) existingId = '';
      delete form.dataset.draftLoading;
      notify(error.message, 'error');
    });
  }
  form.addEventListener('click', async (event) => {
    const next = event.target.closest('a.next[href^="#step-"]');
    if (!next || form.dataset.draftLoading) return;
    const step = next.closest('.step');
    if (!step) return;
    if (validateListingStep(form, step).length) {
      event.preventDefault();
      $('.field-error', step)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      $('.field-error', step)?.previousElementSibling?.focus?.({ preventScroll: true });
      return;
    }
    event.preventDefault();
    try {
      await flushServerDraftSave();
      location.hash = next.hash;
    } catch (error) {
      saveLocalDraftSnapshot(form, existingId);
      notify(`Не удалось сохранить черновик перед переходом: ${error.message}`, 'error');
    }
  });
  form.addEventListener('click', async (event) => {
    const back = event.target.closest('a.back');
    if (!back || form.dataset.draftLoading || saving) return;
    const navigatesToStep = back.hash.startsWith('#step-');
    if (!existingId && !navigatesToStep) {
      debounceSnapshot();
      return;
    }
    event.preventDefault();
    try {
      saving = true;
      await flushServerDraftSave();
      if (navigatesToStep) location.hash = back.hash;
      else location.href = back.href;
    } catch (error) {
      saveLocalDraftSnapshot(form, existingId);
      notify(`Изменения сохранены в браузере, но не на сервере: ${error.message}`, 'error');
    } finally {
      saving = false;
    }
  });
  form.addEventListener('click', async (event) => {
    const finish = event.target.closest('a.next[href="#success"]');
    if (!finish || saving) return;
    event.preventDefault();
    const errors = validateListingStep(form, steps.at(-1), { all: true });
    if (errors.length) {
      const firstFieldError = $('[aria-invalid="true"]', form);
      const targetStep = firstFieldError?.closest('.step') || steps.find((step) => $('.field-error', step));
      if (targetStep) {
        location.hash = targetStep.id;
        requestAnimationFrame(() => {
          $('.field-error', targetStep)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          firstFieldError?.focus?.({ preventScroll: true });
        });
      }
      saveLocalDraftSnapshot(form, existingId);
      notify('Исправьте поля, отмеченные красным.');
      return;
    }
    saving = true;
    const payload = draftFromForm(form);
    finish.setAttribute('aria-disabled', 'true');
    try {
      clearTimeout(serverSaveTimer);
      await fileUploadQueue;
      if (fileUploadError) throw fileUploadError;
      await draftSaveQueue;
      const listing = existingId ? await updateListing(existingId, payload) : await createListing(payload);
      existingId = listing.id || existingId;
      const id = existingId;
      try { localStorage.setItem(ACTIVE_DRAFT_KEY, id); } catch { /* storage may be disabled */ }
      saveLocalDraftSnapshot(form, id);
      await uploadSelectedFiles(form, id);
      await submitListing(id);
      try {
        if (localStorage.getItem(ACTIVE_DRAFT_KEY) === id) localStorage.removeItem(ACTIVE_DRAFT_KEY);
        localStorage.removeItem(listingDraftStorageKey(id));
      } catch { /* storage may be disabled */ }
      location.hash = 'success';
      notify('Объявление отправлено на проверку.');
    } catch (error) {
      saveLocalDraftSnapshot(form, existingId);
      if (error.status === 422 && error.detail?.missing_fields) {
        const fieldLabels = {
          business_type: ['business_type', 'Выберите тип бизнеса.'],
          property_type: ['property_type', 'Выберите тип коммерческой недвижимости.'],
          transfer_method: ['transfer_method', 'Выберите способ передачи бизнеса.'],
          deal_composition: ['deal_composition', 'Выберите состав сделки.'],
          business_name: ['title', 'Укажите название бизнеса.'],
          short_description: ['short_description', 'Добавьте краткое описание.'],
          sale_price: ['price', 'Укажите цену продажи.'],
          country: ['country', 'Укажите страну.'],
          city: ['city', 'Укажите город.'],
          seller_status: ['seller_status', 'Выберите статус продавца.'],
          main_photo: ['photo_main', 'Загрузите главную фотографию.'],
        };
        const missingApiFields = [];
        error.detail.missing_fields.forEach((missing) => {
          const key = Object.keys(fieldLabels).find((field) => missing === field || missing.startsWith(`${field} `));
          if (key) {
            showListingFieldError(form, ...fieldLabels[key]);
            missingApiFields.push(key);
          } else if (missing.includes('photos')) {
            showListingFieldError(form, 'photos_extra', 'Загрузите минимум 5 дополнительных фотографий.');
            missingApiFields.push('photos');
          }
        });
        const fieldNamesByApi = {
          business_type: 'business_type', property_type: 'property_type', transfer_method: 'transfer_method',
          deal_composition: 'deal_composition', business_name: 'title', short_description: 'short_description',
          sale_price: 'price', country: 'country', city: 'city', seller_status: 'seller_status', main_photo: 'photo_main',
        };
        const stepByField = {
          business_type: 'step-1', property_type: 'step-1', transfer_method: 'step-1', deal_composition: 'step-1',
          business_name: 'step-1', short_description: 'step-1', sale_price: 'step-1', country: 'step-2', city: 'step-2',
          seller_status: 'step-9', main_photo: 'step-7', photos: 'step-7',
        };
        const errorStep = steps.find((step) => missingApiFields.some((missing) => stepByField[missing] === step.id));
        const firstInvalid = errorStep && $(
          missingApiFields.map((missing) => `[name="${fieldNamesByApi[missing] || 'photos_extra'}"]`).join(','), errorStep,
        );
        if (errorStep) {
          location.hash = errorStep.id;
          requestAnimationFrame(() => {
            $('.field-error', errorStep)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            firstInvalid?.focus?.({ preventScroll: true });
          });
        }
        notify('Сервер вернул ошибки заполнения. Проверьте отмеченные поля.', 'error');
      } else notify(error.message, 'error');
    } finally {
      saving = false;
      finish.removeAttribute('aria-disabled');
    }
  });
  form.addEventListener('input', (event) => {
    const field = event.target;
    if (field.matches('.js-time')) {
      let digits = field.value.replace(/\D/g, '').slice(0, 4);
      if (digits.length === 1 && Number(digits) > 2) digits = `0${digits}`;
      if (digits.length >= 2 && Number(digits.slice(0, 2)) > 23) digits = `23${digits.slice(2)}`;
      if (digits.length >= 3 && Number(digits[2]) > 5) digits = `${digits.slice(0, 2)}5${digits.slice(3)}`;
      field.value = digits.length > 2 ? `${digits.slice(0, 2)}:${digits.slice(2)}` : digits;
    }
    if (field.name) clearListingFieldError(form, field.name);
    debounceSnapshot();
  });
  form.addEventListener('change', (event) => {
    const field = event.target;
    if (field.matches('input[name="photos_extra"]')) {
      syncPhotoUploadSlots(form);
      clearListingFieldError(form, 'photos_extra');
    }
    if (field.matches('input[type="file"][data-replace-photo-input]')) return;
    if (field.name) clearListingFieldError(form, field.name);
    if (field.matches('.option__input')) updateListingDropdownLabels(form);
    if (field.type === 'file' && field.files?.length) {
      refreshFileLabel(field);
      fileUploadError = null;
      fileUploadQueue = fileUploadQueue.then(async () => {
        try {
          await ensureDraftId();
          await uploadSelectedFiles(form, existingId);
          if (field.isConnected && field.name !== 'photos_extra') refreshFileLabel(field);
          saveLocalDraftSnapshot(form, existingId);
          notify('Файл надёжно сохранён в черновике.');
        } catch (error) {
          fileUploadError = error;
          const alreadyUploaded = field.dataset.uploaded === 'true';
          notify(alreadyUploaded
            ? `Не удалось заменить фотографию: ${error.message}. Старая фотография сохранена.`
            : `Файл пока не сохранён: ${error.message}. Не закрывайте страницу и попробуйте ещё раз.`, 'error');
        }
      });
    }
    debounceSnapshot();
  });
  window.addEventListener('pagehide', () => saveLocalDraftSnapshot(form, existingId));
}

function setKvValue(root, label, value) {
  if (value === undefined || value === null || value === '') return;
  const row = $$('.kv__row', root).find((element) => $('dt', element)?.textContent.trim() === label);
  if (row) $('dd', row).textContent = String(value);
}

function displayEnum(value) {
  const labels = {
    food: 'Общественное питание', retail: 'Розничная торговля', services: 'Услуги', beauty: 'Красота и здоровье',
    entertainment: 'Развлечения', education: 'Образование', logistics: 'Логистика', auto: 'Автобизнес',
    hospitality: 'Гостиничный бизнес', manufacturing: 'Производство', itd: 'IT и цифровые сервисы',
    vending: 'Вендинг', other: 'Другое', free_purpose: 'Помещение свободного назначения', production: 'Производственное',
    kiosk: 'Киоск', needs_repair: 'Требует ремонта', cosmetic_repair: 'Косметический ремонт',
    good_condition: 'Хорошее', excellent_condition: 'Отличное', owner: 'В собственности',
    owner_with_rent: 'Аренда', with_stock: 'С товарным остатком', with_contracts: 'С контрактами',
    full_transfer_training: 'Полная передача с обучением', transfer_no_training: 'Передача без обучения',
    assets_only: 'Передача активов', ip: 'Индивидуальный предприниматель', self_employed: 'Самозанятый',
  };
  return labels[value] || value || '';
}

function makeDetailSection(title, entries) {
  const rows = entries.filter(([, value]) => value !== undefined && value !== null && value !== '');
  if (!rows.length) return null;
  const section = document.createElement('section');
  section.className = 'box';
  const heading = document.createElement('h2');
  heading.className = 'heading heading--box';
  heading.textContent = title;
  const list = document.createElement('dl');
  list.className = 'kv';
  rows.forEach(([label, value]) => {
    const row = document.createElement('div');
    row.className = 'kv__row';
    const term = document.createElement('dt');
    term.textContent = label;
    const description = document.createElement('dd');
    description.textContent = String(value);
    row.append(term, description);
    list.append(row);
  });
  section.append(heading, list);
  return section;
}

function renderDetailTab(id, content) {
  const body = $(`#${id} .tab__body`);
  if (!body) return;
  body.replaceChildren(...content.filter(Boolean));
  if (!body.childElementCount) body.append(emptyState('Продавец пока не добавил эти сведения.'));
}

function buildListingMapSection(item) {
  const section = document.createElement('section');
  section.className = 'listing-map';
  const title = document.createElement('h2');
  title.className = 'listing-map__title';
  title.textContent = 'Местоположение на карте';
  const canvas = document.createElement('div');
  canvas.className = 'listing-map__canvas';
  canvas.setAttribute('role', 'application');
  canvas.setAttribute('aria-label', 'Расположение объявления на карте');
  const note = document.createElement('p');
  note.className = 'listing-map__note';
  const coordinates = item.location_point?.coordinates;
  const longitude = Array.isArray(coordinates) ? Number(coordinates[0]) : NaN;
  const latitude = Array.isArray(coordinates) ? Number(coordinates[1]) : NaN;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    canvas.hidden = true;
    note.textContent = 'Для этого объявления координаты пока не определены.';
  } else if (!window.L) {
    canvas.hidden = true;
    note.textContent = 'Не удалось загрузить библиотеку карты.';
  } else {
    const initialize = () => requestAnimationFrame(() => {
      if (!canvas.isConnected) return;
      const zoom = item.coordinate_precision === 'city' ? 12 : 15;
      const map = window.L.map(canvas, { scrollWheelZoom: false }).setView([latitude, longitude], zoom);
      addOpenStreetMapTiles(map);
      window.L.circleMarker([latitude, longitude], {
        radius: 10,
        color: '#ffffff',
        weight: 3,
        fillColor: '#680A18',
        fillOpacity: 1,
        className: 'miero-map-marker miero-map-marker--selected',
      }).addTo(map);
      requestAnimationFrame(() => map.invalidateSize());
    });
    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(([entry]) => {
        if (!entry.isIntersecting) return;
        observer.disconnect();
        initialize();
      });
      observer.observe(canvas);
    } else {
      initialize();
    }
    if (item.coordinate_precision === 'city') {
      note.textContent = 'Точка приблизительная: указана только привязка к городу.';
    }
  }
  section.append(title, canvas, note);
  return section;
}

function renderListingDetails(item) {
  const yesNo = (value) => value === null || value === undefined ? '' : value ? 'Да' : 'Нет';
  const moneyOrEmpty = (value) => value === null || value === undefined ? '' : formatMoney(value);
  const monthNames = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
  const financials = Array.isArray(item.monthly_financials) ? item.monthly_financials : [];
  const average = (key) => financials.length
    ? financials.reduce((sum, row) => sum + Number(row[key] || 0), 0) / financials.length
    : undefined;
  const revenue = item.avg_monthly_revenue ?? average('revenue');
  const profit = average('net_profit');
  const payback = Number(item.sale_price) > 0 && Number(profit) > 0 ? Number(item.sale_price) / Number(profit) / 12 : undefined;

  const description = document.createElement('div');
  const descriptionTitle = document.createElement('h2');
  descriptionTitle.className = 'heading heading--xl';
  descriptionTitle.textContent = 'Описание';
  const descriptionText = document.createElement('p');
  descriptionText.className = 'text';
  descriptionText.textContent = item.full_description || item.short_description || 'Описание пока не добавлено.';
  description.append(descriptionTitle, descriptionText, buildListingMapSection(item));
  const reason = item.sale_reason ? makeDetailSection('Причина продажи', [['Причина', item.sale_reason]]) : null;
  renderDetailTab('tab-main', [description, reason, makeDetailSection('Основные характеристики', [
    ['Тип бизнеса', displayEnum(item.business_type)], ['Состав сделки', displayEnum(item.deal_composition)],
    ['Тип коммерческой недвижимости', displayEnum(item.property_type)], ['Состояние помещения', displayEnum(item.property_condition)],
    ['Способ передачи бизнеса', displayEnum(item.transfer_method)], ['Товарный остаток включён в цену', yesNo(item.stock_included)],
    ['Стоимость товарного остатка', moneyOrEmpty(item.stock_value)],
  ])]);

  const location = item.location || {};
  renderDetailTab('tab-location', [makeDetailSection('Расположение и помещение', [
    ['Страна', location.country || item.country], ['Город', location.city || item.city], ['Улица', location.street || item.street],
    ['Дом', location.house || item.house], ['Этаж', item.floor_number], ['Площадь помещения', item.area_sqm ? `${item.area_sqm} м²` : ''],
    ['Отдельный вход', yesNo(item.has_separate_entrance)], ['Количество парковочных мест', item.parking_spaces],
    ['Высота потолков', item.ceiling_height ? `${item.ceiling_height} м` : ''], ['Режим работы', item.working_hours],
  ])]);

  const equipment = Array.isArray(item.equipment_list) ? item.equipment_list : [];
  renderDetailTab('tab-equipment', equipment.map((entry) => makeDetailSection(entry.equipment_name || 'Оборудование', [
    ['Бренд/модель', entry.equipment_brand], ['Состояние', displayEnum(entry.equipment_condition)],
    ['Год приобретения', entry.equipment_purchase_year], ['Стоимость', moneyOrEmpty(entry.equipment_value)],
  ])));

  const months = financials.map((entry) => makeDetailSection(monthNames[Number(String(entry.month).slice(-2)) - 1] || entry.month, [
    ['Выручка', moneyOrEmpty(entry.revenue)], ['Общие расходы', moneyOrEmpty(entry.total_expenses)],
    ['ЖКХ', moneyOrEmpty(entry.utilities_expenses)], ['Аренда', moneyOrEmpty(entry.rent_expenses)],
    ['Фонд оплаты труда', moneyOrEmpty(entry.payroll_expenses)], ['Закупки', moneyOrEmpty(entry.purchases_expenses)],
    ['Налоги', moneyOrEmpty(entry.taxes_expenses)], ['Маркетинг', moneyOrEmpty(entry.marketing_expenses)],
    ['Прочие расходы', moneyOrEmpty(entry.other_expenses)], ['Чистая прибыль', moneyOrEmpty(entry.net_profit)],
  ]));
  const analytics = item.user_analytics && typeof item.user_analytics === 'object' ? item.user_analytics : {};
  const financeAnalysis = buildFinanceAnalysis(financials, analytics, item.sale_price);
  renderDetailTab('tab-finance', [financeAnalysis, makeDetailSection('Показатели', [
    ['Средняя выручка в месяц', moneyOrEmpty(revenue)], ['Средняя прибыль в месяц', moneyOrEmpty(profit)],
    ['Средний чек', moneyOrEmpty(item.average_check)], ['Заказов в месяц', item.monthly_orders],
    ['Уникальных клиентов в месяц', item.monthly_clients_unique],
    ['Месяцы повышенной загрузки', item.seasonality_months?.map((month) => monthNames[month - 1]).filter(Boolean).join(', ')],
    ['Часы пиковой нагрузки', item.peak_hours?.join(', ')], ['Контракты с поставщиками', yesNo(item.supplier_contracts)],
    ['Условия поставщиков', item.supplier_details], ['Дебиторская задолженность', moneyOrEmpty(item.debts_receivable)],
    ['Кредиторская задолженность', moneyOrEmpty(item.debts_payable)], ['Судебные претензии', yesNo(item.legal_claims)],
    ['Пояснение по претензиям', item.legal_claims_details], ['Оборудование в лизинге', yesNo(item.equipment_lease)],
    ['Ежемесячные платежи по кредитам и лизингу', moneyOrEmpty(item.monthly_loan_payments)],
    ['Размер клиентской базы', item.customer_base_size],
    ['Доля постоянных клиентов', item.repeat_customer_rate === null || item.repeat_customer_rate === undefined ? '' : `${Math.round(item.repeat_customer_rate * 100)}%`],
    ['Структура затрат', item.cost_structure?.join(', ')],
  ]), ...months]);

  const staff = Array.isArray(item.staff_details) ? item.staff_details : [];
  const staffTable = staff.length ? document.createElement('table') : null;
  if (staffTable) {
    staffTable.className = 'staff-table';
    const tbody = document.createElement('tbody');
    const header = document.createElement('tr');
    ['Должность', 'Количество', 'Средняя зарплата'].forEach((text) => {
      const cell = document.createElement('th'); cell.textContent = text; header.append(cell);
    });
    const thead = document.createElement('thead'); thead.append(header);
    staff.forEach((entry) => {
      const row = document.createElement('tr');
      [entry.position, `${entry.count} чел.`, formatMoney(entry.salary)].forEach((text) => {
        const cell = document.createElement('td'); cell.textContent = text; row.append(cell);
      });
      tbody.append(row);
    });
    staffTable.append(thead, tbody);
  }
  const staffTitle = document.createElement('h2');
  staffTitle.className = 'heading';
  staffTitle.textContent = 'Список сотрудников';
  renderDetailTab('tab-staff', [makeDetailSection('Персонал и бизнес', [
    ['Количество сотрудников', item.staff_count], ['Возраст бизнеса', item.business_age_months === null || item.business_age_months === undefined ? '' : `${item.business_age_months} мес.`],
    ['Наличие лицензий', yesNo(item.has_licenses)], ['Долгосрочные контракты', yesNo(item.has_contracts)],
  ]), staffTable ? staffTitle : null, staffTable]);

  // Compliance documents are private and are intentionally not part of the public catalog response.
  $('#tab-fire')?.remove();
  $$('a[href="#tab-fire"]').forEach((link) => link.remove());
  $$('.pager__btn--next[href="#tab-fire"]').forEach((link) => link.remove());

  const metrics = [...$$('.stats__item')];
  const metricValues = [revenue, profit, payback];
  metrics.forEach((row, index) => {
    const value = metricValues[index];
    if (value === undefined || value === null || !Number.isFinite(Number(value))) row.hidden = true;
    else $('dd', row).textContent = index === 2 ? `${Number(value).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} лет` : formatMoney(value);
  });
}

function buildFinanceAnalysis(financials, analytics, salePrice) {
  const section = document.createElement('section');
  section.className = 'finance-analysis';
  section.setAttribute('aria-labelledby', 'finance-analysis-title');
  const title = document.createElement('h2');
  title.className = 'heading heading--xl';
  title.id = 'finance-analysis-title';
  title.textContent = 'Финансовая аналитика от ИИ';
  const note = document.createElement('p');
  note.className = 'finance-analysis__note';
  note.textContent = 'Сводные показатели рассчитаны по финансовым данным объявления и носят информационный характер.';
  section.append(title, note);

  const metrics = [
    ['Средняя выручка', analytics.average_monthly_revenue],
    ['Средняя чистая прибыль', analytics.average_monthly_net_profit],
    ['Окупаемость', analytics.payback_months],
  ].filter(([, value]) => Number.isFinite(Number(value)) && value !== null && value !== '');
  if (metrics.length) {
    const cards = document.createElement('div');
    cards.className = 'finance-analysis__metrics';
    metrics.forEach(([label, value]) => {
      const card = document.createElement('article');
      card.className = 'finance-analysis__metric';
      const caption = document.createElement('span');
      caption.textContent = label;
      const amount = document.createElement('strong');
      amount.textContent = label === 'Окупаемость'
        ? `${Number(value).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} мес.`
        : formatMoney(value);
      card.append(caption, amount);
      cards.append(card);
    });
    section.append(cards);
  }

  const priceMin = analytics.fair_range_min;
  const priceMax = analytics.fair_range_max;
  const hasPriceMin = priceMin !== null && priceMin !== undefined && priceMin !== '' && Number.isFinite(Number(priceMin));
  const hasPriceMax = priceMax !== null && priceMax !== undefined && priceMax !== '' && Number.isFinite(Number(priceMax));
  if (hasPriceMin || hasPriceMax) {
    const range = document.createElement('p');
    range.className = 'finance-analysis__range';
    const validMin = hasPriceMin ? formatMoney(priceMin) : '—';
    const validMax = hasPriceMax ? formatMoney(priceMax) : '—';
    range.textContent = `Ориентировочный диапазон стоимости: ${validMin} – ${validMax}`;
    section.append(range);
  }

  const forecast = analytics.forecast_direction || analytics.revenue_trend;
  if (forecast) {
    const forecastText = document.createElement('p');
    forecastText.className = 'finance-analysis__range';
    const labels = { positive: 'положительная динамика', growth: 'рост', stable: 'стабильная динамика', negative: 'снижение', decline: 'снижение', up: 'рост', down: 'снижение', unknown: 'недостаточно данных' };
    forecastText.textContent = `Прогноз динамики: ${labels[String(forecast).toLowerCase()] || String(forecast)}`;
    section.append(forecastText);
  }

  const chart = buildFinanceChart(financials);
  if (chart) section.append(chart);
  else {
    const empty = document.createElement('p');
    empty.className = 'finance-analysis__empty';
    empty.textContent = Object.keys(analytics).length
      ? 'Для графика пока недостаточно данных по месяцам.'
      : 'AI-отчёт и помесячные финансовые данные пока не опубликованы.';
    section.append(empty);
  }
  if (!metrics.length && !Number.isFinite(Number(salePrice))) {
    const disclaimer = document.createElement('p');
    disclaimer.className = 'finance-analysis__empty';
    disclaimer.textContent = 'Показатели появятся после публикации финансовых данных продавцом.';
    section.append(disclaimer);
  }
  return section;
}

function buildFinanceChart(financials) {
  const points = financials
    .map((row) => ({
      month: String(row.month || ''),
      revenue: row.revenue === null || row.revenue === undefined || row.revenue === '' ? Number.NaN : Number(row.revenue),
      profit: row.net_profit === null || row.net_profit === undefined || row.net_profit === '' ? Number.NaN : Number(row.net_profit),
    }))
    .filter((row) => row.month && Number.isFinite(row.revenue) && Number.isFinite(row.profit));
  if (!points.length) return null;

  const width = 720;
  const height = 260;
  const padding = { top: 24, right: 24, bottom: 54, left: 74 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const max = Math.max(1, ...points.map((point) => Math.max(point.revenue, point.profit)));
  const x = (index) => padding.left + (points.length === 1 ? plotWidth / 2 : index * plotWidth / (points.length - 1));
  const y = (value) => padding.top + plotHeight - (Math.max(0, value) / max) * plotHeight;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'График выручки и чистой прибыли по месяцам');
  svg.classList.add('finance-chart');
  const add = (tag, attrs, text) => {
    const node = document.createElementNS(svg.namespaceURI, tag);
    Object.entries(attrs).forEach(([key, value]) => node.setAttribute(key, String(value)));
    if (text) node.textContent = text;
    svg.append(node);
    return node;
  };
  [0, 0.5, 1].forEach((ratio) => {
    const lineY = padding.top + plotHeight * ratio;
    add('line', { x1: padding.left, y1: lineY, x2: width - padding.right, y2: lineY, class: 'finance-chart__grid' });
    add('text', { x: padding.left - 8, y: lineY + 4, 'text-anchor': 'end', class: 'finance-chart__axis' },
      formatCompactMoney(max * (1 - ratio)));
  });
  const revenuePath = points.map((point, index) => `${index ? 'L' : 'M'} ${x(index)} ${y(point.revenue)}`).join(' ');
  const profitPath = points.map((point, index) => `${index ? 'L' : 'M'} ${x(index)} ${y(point.profit)}`).join(' ');
  add('path', { d: revenuePath, class: 'finance-chart__line finance-chart__line--revenue' });
  add('path', { d: profitPath, class: 'finance-chart__line finance-chart__line--profit' });
  points.forEach((point, index) => {
    const revenuePoint = add('circle', {
      cx: x(index), cy: y(point.revenue), r: 4,
      class: 'finance-chart__point finance-chart__point--revenue',
    });
    const revenueTitle = document.createElementNS(svg.namespaceURI, 'title');
    revenueTitle.textContent = `${point.month}: выручка ${formatMoney(point.revenue)}`;
    revenuePoint.append(revenueTitle);

    const profitPoint = add('circle', {
      cx: x(index), cy: y(point.profit), r: 4,
      class: 'finance-chart__point finance-chart__point--profit',
    });
    const profitTitle = document.createElementNS(svg.namespaceURI, 'title');
    profitTitle.textContent = `${point.month}: прибыль ${formatMoney(point.profit)}`;
    profitPoint.append(profitTitle);
    add('text', { x: x(index), y: height - padding.bottom + 20, 'text-anchor': 'middle', class: 'finance-chart__axis' }, point.month.slice(0, 7));
  });
  const wrapper = document.createElement('div');
  wrapper.className = 'finance-analysis__chart-wrap';
  const legend = document.createElement('div');
  legend.className = 'finance-chart__legend';
  [['Выручка', 'revenue'], ['Чистая прибыль', 'profit']].forEach(([label, kind]) => {
    const item = document.createElement('span');
    item.className = `finance-chart__legend-item finance-chart__legend-item--${kind}`;
    item.textContent = label;
    legend.append(item);
  });
  wrapper.append(svg, legend);
  return wrapper;
}

function formatCompactMoney(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '—';
  return `${new Intl.NumberFormat('ru-RU', { notation: 'compact', maximumFractionDigits: 1 }).format(amount)} ₽`;
}

/**
 * Публичная карточка берётся из каталога (search-service). Каталог обновляется асинхронно
 * после одобрения модерацией, поэтому сразу после публикации владелец может получить 404.
 * Владельцу (есть сессия) в этом случае отдаём собственное объявление из listing-service:
 * сервер сам проверяет владельца (user_id из JWT) и не раскрывает чужие черновики.
 * Ожидание индексации — короткий backoff только для собственного объявления в статусе публикации.
 */
const CATALOG_RETRY_DELAYS_MS = [500, 1000, 2000];

function wait(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function loadListingForDetail(id) {
  try {
    return await getPublishedListing(id);
  } catch (error) {
    if (error.status !== 404) throw error;
    if (!loadedUser) throw error;
  }
  let own;
  try {
    own = await getListing(id);
  } catch {
    throw new Error('Объявление не найдено');
  }
  if (own.status !== 'published' && own.status !== 'on_moderation') {
    throw new Error('Объявление не опубликовано');
  }
  for (const delay of CATALOG_RETRY_DELAYS_MS) {
    await wait(delay);
    try {
      return await getPublishedListing(id);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  return own;
}

async function loadListingDetail() {
  const listingPage = $('[data-listing-page]');
  listingPage?.setAttribute('aria-busy', 'true');
  const titleNode = $('.summary__title');
  if (titleNode) titleNode.textContent = 'Загрузка объявления…';
  const addressNode = $('.summary__address');
  if (addressNode) addressNode.textContent = '';
  const priceNode = $('.summary__price');
  if (priceNode) priceNode.textContent = '';
  $('.seller__name')?.replaceChildren();
  $('.seller__role')?.replaceChildren();
  $('.seller__seen')?.remove();
  $$('.seller__btn').forEach((button) => { button.hidden = true; });
  $('.summary__fav')?.setAttribute('hidden', '');
  $('.summary__badge')?.replaceChildren();
  $('#tab-fire')?.remove();
  $$('a[href="#tab-fire"]').forEach((link) => link.remove());
  renderDetailTab('tab-main', [emptyState('Загрузка объявления…')]);
  renderDetailTab('tab-location', [emptyState('Загрузка объявления…')]);
  renderDetailTab('tab-equipment', [emptyState('Загрузка объявления…')]);
  renderDetailTab('tab-finance', [emptyState('Загрузка объявления…')]);
  renderDetailTab('tab-staff', [emptyState('Загрузка объявления…')]);
  $$('.stats__item').forEach((row) => { row.hidden = true; });
  const id = listingIdFromHash();
  if (!id) {
    // Ссылка без корректного ID объявления: владельцу открываем «Мои объявления»,
    // а не оставляем на сломанной карточке; гостю показываем заглушку с каталогом.
    if (getAccessToken() && loadedUser?.role === 'user') {
      notify('Объявление не найдено или уже снято с публикации.', 'error');
      location.replace('my-listings.html');
      return;
    }
    const message = 'В ссылке не указан корректный ID объявления.';
    ['tab-main', 'tab-location', 'tab-equipment', 'tab-finance', 'tab-staff'].forEach((tab) => {
      renderDetailTab(tab, [emptyState(message, 'Открыть каталог', 'catalog.html')]);
    });
    if (titleNode) titleNode.textContent = 'Объявление не найдено';
    document.title = 'Объявление не найдено — MieroVenture';
    listingPage?.setAttribute('aria-busy', 'false');
    return notify(message, 'error');
  }
  try {
    const item = await loadListingForDetail(id);
    const title = item.business_name || 'Бизнес на продаже';
    document.title = `${title} — MieroVenture`;
    const city = item.location?.city || item.city || '';
    const address = [city, item.location?.street || item.street, item.location?.house || item.house].filter(Boolean).join(', ');
    $('.summary__title')?.replaceChildren(document.createTextNode(title));
    $('.summary__address')?.replaceChildren(document.createTextNode(address || 'Местоположение не указано'));
    $('.summary__price')?.replaceChildren(document.createTextNode(formatMoney(item.sale_price)));
    const badge = $('.summary__badge');
    if (badge) badge.textContent = item.verification_status === 'deep' ? 'Глубокая проверка' : 'Базовая проверка';
    const mainPhoto = $('.gallery__main');
    const photos = [item.main_photo, ...(item.photos || [])].filter(Boolean);
    let activePhotoIndex = 0;
    const thumbButtons = $$('.gallery__thumb:not(.gallery__thumb--more)');
    const previousButton = $('.gallery__arrow[aria-label*="Предыдущ"]');
    const nextButton = $('.gallery__arrow[aria-label*="Следующ"]');
    const moreButton = $('.gallery__thumb--more');
    const showPhoto = (index) => {
      if (!photos.length) {
        placeImage(mainPhoto, null);
        return;
      }
      activePhotoIndex = (index + photos.length) % photos.length;
      placeImage(mainPhoto, photos[activePhotoIndex]);
      const visibleThumbCount = Math.min(thumbButtons.length, Math.max(0, photos.length - 1));
      thumbButtons.forEach((button, position) => {
        const photoIndex = (activePhotoIndex + position + 1) % photos.length;
        button.dataset.photoIndex = String(photoIndex);
        button.hidden = position >= visibleThumbCount;
        if (!button.hidden) {
          placeImage(button, photos[photoIndex]);
          button.classList.remove('is-active');
          button.setAttribute('aria-label', `Показать фото ${photoIndex + 1}`);
        }
      });
      if (moreButton) {
        moreButton.hidden = photos.length <= visibleThumbCount + 1;
        moreButton.textContent = photos.length > visibleThumbCount + 1 ? `+${photos.length - visibleThumbCount - 1}` : '';
        moreButton.setAttribute('aria-label', `Показать ещё фото, всего ${photos.length}`);
      }
      if (previousButton) previousButton.disabled = photos.length < 2;
      if (nextButton) nextButton.disabled = photos.length < 2;
    };
    showPhoto(0);
    thumbButtons.forEach((button) => button.addEventListener('click', () => showPhoto(Number(button.dataset.photoIndex))));
    previousButton?.addEventListener('click', () => showPhoto(activePhotoIndex - 1));
    nextButton?.addEventListener('click', () => showPhoto(activePhotoIndex + 1));
    moreButton?.addEventListener('click', () => showPhoto(activePhotoIndex + thumbButtons.length + 1));
    renderListingDetails(item);
    const sellerName = $('.seller__name');
    if (sellerName && item.seller_name) sellerName.textContent = item.seller_name;
    const sellerRole = $('.seller__role');
    if (sellerRole) sellerRole.textContent = displayEnum(item.seller_status) || 'Продавец';
    const sellerProfile = $('.seller__profile-link');
    if (sellerProfile && item.seller_id) {
      sellerProfile.href = `public-profile.html?id=${encodeURIComponent(item.seller_id)}`;
      sellerProfile.hidden = false;
    }
    const sellerAvatarLink = $('.seller__avatar-link');
    if (sellerAvatarLink && item.seller_id) {
      sellerAvatarLink.href = `public-profile.html?id=${encodeURIComponent(item.seller_id)}`;
      sellerAvatarLink.hidden = false;
    }
    $('.seller__seen')?.remove();
    const contact = $('.seller__btn--primary');
    if (contact && item.seller_id) {
      contact.hidden = false;
      contact.addEventListener('click', async (event) => {
        event.preventDefault();
        if (!getAccessToken()) {
          sessionStorage.setItem('mieroventure.redirect', `messages.html#${encodeURIComponent(item.seller_id)}`);
          location.href = 'login.html';
          return;
        }
        location.href = `messages.html#${encodeURIComponent(item.seller_id)}`;
      });
    } else if (contact) {
      contact.hidden = true;
    }
    const phoneLink = $('.seller__btn--outline');
    if (!item.seller_phone && phoneLink) phoneLink.hidden = true;
    else if (phoneLink) { phoneLink.href = `tel:${item.seller_phone}`; phoneLink.hidden = false; }
    const favorite = $('.summary__fav');
    if (favorite) {
      favorite.hidden = false;
      favorite.dataset.listingId = id;
      updateIconFavorite(favorite, favoriteIds().includes(String(id)));
    }
    if (isListingGuestView()) applyListingGuestView();
    listingPage?.setAttribute('aria-busy', 'false');
    if (getAccessToken()) {
      me().then((viewer) => {
        loadedUser = viewer;
        if (viewer.role !== 'moderator' || $('.moderator-remove-listing')) return;
        const removeButton = document.createElement('button');
        removeButton.type = 'button';
        removeButton.className = 'moderator-remove-listing';
        removeButton.textContent = 'Снять объявление с каталога';
        removeButton.addEventListener('click', async () => {
          const reason = prompt('Укажите причину снятия объявления:');
          if (!reason || reason.trim().length < 3) return;
          removeButton.disabled = true;
          try {
            await removeFromCatalog(id, reason.trim());
            notify('Команда на снятие с каталога отправлена.');
            location.href = 'catalog.html';
          } catch (error) {
            notify(error.message, 'error');
            removeButton.disabled = false;
          }
        });
        $('.summary__info')?.append(removeButton);
      }).catch(() => {});
    }
  } catch (error) {
    // Владелец, попавший на несуществующее или уже снятое/удалённое объявление, переходит
    // в «Мои объявления», а не остаётся на сломанной карточке. Гостям и модераторам показываем
    // понятную заглушку со ссылкой на каталог.
    if (getAccessToken() && loadedUser?.role === 'user') {
      notify('Объявление не найдено или уже снято с публикации.', 'error');
      location.replace('my-listings.html');
      return;
    }
    const message = error.status === 404
      ? 'Объявление не найдено или уже снято с публикации.'
      : `Не удалось загрузить объявление: ${error.message}`;
    ['tab-main', 'tab-location', 'tab-equipment', 'tab-finance', 'tab-staff'].forEach((tab) => {
      renderDetailTab(tab, [emptyState(message, 'Вернуться в каталог', 'catalog.html')]);
    });
    if (titleNode) titleNode.textContent = 'Объявление не найдено';
    document.title = 'Объявление не найдено — MieroVenture';
    listingPage?.setAttribute('aria-busy', 'false');
    notify(message, 'error');
  } finally {
    // Safety net: never leave the card hidden if an unexpected error escaped the branches above.
    listingPage?.setAttribute('aria-busy', 'false');
  }
}

async function loadPublicProfile() {
  const root = $('[data-public-profile]');
  if (!root) return;
  const sellerId = new URLSearchParams(location.search).get('id') || decodeURIComponent(location.hash.slice(1));
  if (!sellerId) {
    root.append(emptyState('Профиль продавца не указан.', 'Перейти в каталог', 'catalog.html'));
    root.setAttribute('aria-busy', 'false');
    return;
  }
  root.setAttribute('aria-busy', 'true');
  const listingContainer = $('[data-profile-listings]', root);
  if (listingContainer) listingContainer.replaceChildren(emptyState('Загружаем объявления…'));
  try {
    const [profile, response] = await Promise.all([getPublicProfile(sellerId), getSellerListings(sellerId)]);
    const name = [profile.last_name, profile.first_name, profile.patronymic].filter(Boolean).join(' ') || 'Продавец';
    const title = $('[data-profile-name]', root);
    const email = $('[data-profile-email]', root);
    const phone = $('[data-profile-phone]', root);
    const avatar = $('[data-profile-avatar]', root);
    if (title) title.textContent = name;
    if (email) {
      email.textContent = profile.email || 'Не указан';
      email.hidden = !profile.email;
      if (profile.email) email.href = `mailto:${profile.email}`;
    }
    if (phone) {
      phone.textContent = profile.phone || 'Не указан';
      phone.hidden = !profile.phone;
      if (profile.phone) phone.href = `tel:${profile.phone}`;
    }
    if (avatar && profile.avatar) {
      try {
        const avatarUrl = new URL(profile.avatar, location.href);
        if (avatarUrl.origin === location.origin && avatarUrl.pathname.startsWith('/public/avatars/')) {
          avatar.style.backgroundImage = `url("${avatarUrl.href.replaceAll('"', '%22')}")`;
        }
      } catch { /* Keep the initials avatar if the saved URL is malformed. */ }
    }
    const description = $('[data-profile-description]', root);
    if (description) description.textContent = profile.business_description || 'Продавец пока не добавил описание.';
    const list = $('[data-profile-listings]', root);
    const items = Array.isArray(response?.items) ? response.items : [];
    if (!list) {
      root.setAttribute('aria-busy', 'false');
      return;
    }
    list.replaceChildren();
    if (!items.length) {
      list.append(emptyState('У продавца пока нет опубликованных объявлений.'));
      root.setAttribute('aria-busy', 'false');
      return;
    }
    items.forEach((item) => {
      const card = document.createElement('a');
      card.className = 'public-profile__listing';
      card.href = listingUrl(item.listing_id);
      const image = document.createElement('span');
      image.className = 'public-profile__listing-image';
      placeImage(image, item.main_photo || item.photos?.[0]);
      const details = document.createElement('span');
      details.className = 'public-profile__listing-details';
      const listingName = document.createElement('strong');
      listingName.textContent = item.business_name || 'Бизнес на продаже';
      const price = document.createElement('span');
      price.textContent = formatMoney(item.sale_price);
      const city = document.createElement('span');
      city.textContent = item.location?.city || 'Город не указан';
      details.append(listingName, price, city);
      card.append(image, details);
      list.append(card);
    });
    root.setAttribute('aria-busy', 'false');
  } catch (error) {
    if (listingContainer) {
      listingContainer.replaceChildren(emptyState(error.status === 404 ? 'Публичный профиль не найден.' : `Не удалось загрузить профиль: ${error.message}`, 'Вернуться в каталог', 'catalog.html'));
    }
    root.setAttribute('aria-busy', 'false');
  }
}

async function loadModerationQueue() {
  const { makeRiskSparkline } = await import('./moderation-reports.js');
  const list = $('.queue__list');
  if (!list) return [];
  // Card markup lives in <template>, so the list is empty until real data arrives (no placeholder flash).
  const template = document.getElementById('queue-card-template')?.content.querySelector('li') || null;
  list.replaceChildren();
  const loading = document.createElement('li');
  loading.append(emptyState('Загрузка очереди…'));
  list.append(loading);
  try {
    const result = await getModerationCases();
    const items = asItems(result);
    list.replaceChildren();
    if (!items.length) {
      const li = document.createElement('li');
      li.append(emptyState('Очередь на модерацию пуста.'));
      list.append(li);
      return [];
    }
    items.forEach((item) => {
      const row = template?.cloneNode(true) || document.createElement('li');
      const card = $('.mod-card', row) || row;
      const listing = item.listing_snapshot || {};
      const ai = item.analytics_reports?.ai_report || {};
      const flags = Array.isArray(ai.red_flags) ? ai.red_flags : [];
      card.dataset.listingId = item.listing_id;
      card.dataset.price = String(Number(listing.sale_price) || 0);
      card.dataset.order = String(Date.parse(item.created_at || '') || 0);
      card.dataset.score = String(Number(ai.red_flag_score) || 0);
      card.dataset.risk = String(({ low: 1, moderate: 2, high: 3, critical: 4 })[ai.red_flag_rating] || 0);
      $('.mod-card__title', card)?.replaceChildren(document.createTextNode(listing.business_name || 'Без названия'));
      $('.mod-card__price', card)?.replaceChildren(document.createTextNode(formatMoney(listing.sale_price)));
      const meta = $$('.mod-card__meta li', card);
      setIconText(meta[0], listing.city || 'Город не указан');
      setIconText(meta[1], displayEnum(listing.business_type) || 'Другое');
      const date = $('.mod-card__date time', card);
      if (date && item.created_at) {
        date.dateTime = item.created_at;
        date.textContent = new Date(item.created_at).toLocaleDateString('ru-RU');
      }
      const photoFiles = listing.files || listing.media_files || {};
      const cover = $('.mod-card__image', card);
      if (cover) {
        cover.removeAttribute('aria-hidden');
        cover.setAttribute('role', 'img');
        cover.setAttribute('aria-label', `Главное фото: ${listing.business_name || 'объявление'}`);
        setModerationImage(cover, safeModerationImage(photoFiles.main_photo || photoFiles.photos?.[0] || listing.main_photo || listing.photos?.[0]));
      }
      const score = $('.score', card);
      if (score) {
        score.hidden = false;
        score.setAttribute('aria-label', `AI: ${Number(ai.red_flag_score) || 0} баллов риска, порог высокого риска — 5, уровень ${ai.red_flag_rating || 'не указан'}`);
        const gauge = $('.score__gauge', score);
        if (gauge) {
          gauge.replaceChildren();
          const value = document.createElement('strong'); value.className = 'score__value'; value.textContent = `${Number(ai.red_flag_score) || 0} баллов`;
          const track = document.createElement('span'); track.className = 'score__track'; track.setAttribute('aria-hidden', 'true');
          const fill = document.createElement('span'); fill.className = `score__fill score__fill--${ai.red_flag_rating || 'unknown'}`;
          fill.style.width = `${Math.max(0, Math.min(100, (Number(ai.red_flag_score) || 0) / 5 * 100))}%`;
          track.append(fill);
          const rating = document.createElement('span'); rating.className = 'score__rating';
          rating.textContent = ({ critical: 'Критический', high: 'Высокий', moderate: 'Умеренный', low: 'Низкий' })[ai.red_flag_rating] || 'Нет оценки';
          gauge.append(value, track, rating);
          gauge.append(makeRiskSparkline(ai.red_flag_score, ai.red_flag_rating));
        }
      }
      const issueSection = $('.mod-card__issues', card);
      const issueList = $('.issues__list', card);
      if (issueList) {
        issueList.replaceChildren();
        flags.slice(0, 3).forEach((flag) => {
          const issue = document.createElement('li');
          issue.className = 'issue';
          const code = document.createElement('span');
          code.className = 'issue__code';
          code.textContent = flag.code || 'AI';
          const description = document.createElement('span');
          description.className = 'issue__text';
          description.textContent = flag.evidence || flag.code || 'Требуется ручная проверка';
          issue.append(code, description);
          issueList.append(issue);
        });
      }
      issueSection?.toggleAttribute('hidden', flags.length === 0);
      const risk = $('.risk', card);
      const riskLabel = ({ critical: 'Критический риск', high: 'Высокий риск', moderate: 'Требуется проверка', low: 'Низкий риск' })[ai.red_flag_rating];
      if (risk && riskLabel && ai.red_flag_rating !== 'low') {
        risk.className = `risk risk--${ai.red_flag_rating}`;
        const label = risk.querySelector('span:last-child');
        if (label) label.textContent = riskLabel;
        risk.hidden = false;
      } else if (risk) risk.hidden = true;
      const link = $('.mod-card__more', card);
      if (link) link.href = `moderation-detail.html#${encodeURIComponent(item.id)}`;
      list.append(row);
    });
    return items;
  } catch (error) {
    list.replaceChildren();
    const li = document.createElement('li');
    li.append(emptyState(`Не удалось загрузить очередь: ${error.message}`));
    list.append(li);
    return [];
  }
}

async function bindModerationDetail() {
  const { makeReportCharts, makeReportSection } = await import('./moderation-reports.js');
  const container = $('.detail__container');
  const objectTemplate = $('.object-card', container)?.cloneNode(true);
  const decisionTemplate = $('.decision-row', container)?.cloneNode(true);
  container?.replaceChildren(emptyState('Загрузка объявления…'));
  const id = listingIdFromHash();
  if (!id) {
    container?.replaceChildren(emptyState('Откройте объявление из очереди модерации.'));
    return;
  }
  try {
    const moderationCase = await getModerationCase(id);
    const viewableStatuses = new Set(['pending', 'approved', 'auto_approved', 'removed']);
    if (!moderationCase || !viewableStatuses.has(moderationCase.status)) {
      container?.replaceChildren(emptyState('Объявление не найдено в очереди модерации.', 'Вернуться в очередь', 'moderation-queue.html'));
      return;
    }
    const item = moderationCase.listing_snapshot || {};
    const aiReport = moderationCase.analytics_reports?.ai_report || {};
    const scriptsReport = moderationCase.analytics_reports?.scripts_report || {};
    if (!objectTemplate || !decisionTemplate || !container) return;
    container.replaceChildren(objectTemplate, decisionTemplate);
    // The HTML contains visual placeholders; moderation must display only values from this case's reports.
    $$('.chart-section, .analysis-grid, .checks-section', objectTemplate).forEach((section) => section.remove());
    const title = $('.object-title', container);
    if (title) title.textContent = item.business_name || 'Объявление';
    const address = [item.city, item.street, item.house].filter(Boolean).join(', ');
    const addressNode = $('.object-address', container);
    if (addressNode) addressNode.textContent = address || 'Местоположение не указано';
    $('.object-price', container)?.replaceChildren(document.createTextNode(formatMoney(item.sale_price)));
    const finances = item.monthly_financials || [];
    const average = (key) => finances.length
      ? finances.reduce((sum, row) => sum + Number(row[key] || 0), 0) / finances.length
      : undefined;
    const revenue = average('revenue');
    const expenses = average('total_expenses');
    const profit = average('net_profit');
    const payback = Number(item.sale_price) > 0 && Number(profit) > 0 ? Number(item.sale_price) / Number(profit) / 12 : undefined;
    const values = [revenue, profit, payback];
    $$('.object-stats > div', container).forEach((row, index) => {
      const value = values[index];
      row.hidden = value === undefined;
      if (value !== undefined) $('strong', row).textContent = index === 2 ? `${value.toLocaleString('ru-RU', { maximumFractionDigits: 1 })} лет` : formatMoney(value);
    });
    const metrics = [revenue, expenses, profit, revenue && expenses !== undefined ? `${((revenue - expenses) / revenue * 100).toFixed(1)}%` : undefined, payback];
    $$('.object-metrics > div', container).forEach((row, index) => {
      row.hidden = metrics[index] === undefined;
      if (metrics[index] !== undefined) $('strong', row).textContent = index === 3
        ? metrics[index]
        : index === 4 ? `${metrics[index].toLocaleString('ru-RU', { maximumFractionDigits: 1 })} лет` : `${formatMoney(metrics[index])} / месяц`;
    });
    const itemMedia = item.files || item.media_files || {};
    const photoUrls = [...new Set([itemMedia.main_photo, ...(Array.isArray(itemMedia.photos) ? itemMedia.photos : []), item.main_photo, ...(Array.isArray(item.photos) ? item.photos : [])]
      .map(safeModerationImage).filter(Boolean))];
    const mainPhoto = $('.object-gallery__main', container);
    mainPhoto?.setAttribute('role', 'group');
    mainPhoto?.setAttribute('aria-label', 'Фотографии объявления');
    mainPhoto?.setAttribute('tabindex', '0');
    const photoCounter = document.createElement('span');
    photoCounter.className = 'gallery-counter';
    photoCounter.setAttribute('aria-live', 'polite');
    mainPhoto?.replaceChildren(photoCounter);
    $$('.gallery-thumb', container).forEach((thumbnail) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = thumbnail.className;
      button.setAttribute('aria-label', 'Показать фото');
      thumbnail.replaceWith(button);
    });
    const previousPhoto = $('.gallery-arrow--prev', container);
    const nextPhoto = $('.gallery-arrow--next', container);
    const thumbnailButtons = $$('.gallery-thumb', container);
    const morePhotos = $('.gallery-more', container);
    let activePhotoIndex = 0;
    const showPhoto = (index) => {
      if (!photoUrls.length) {
        mainPhoto?.classList.add('placeholder');
        if (photoCounter) photoCounter.textContent = 'Фотографии не добавлены';
        thumbnailButtons.forEach((button) => { button.hidden = true; });
        if (morePhotos) morePhotos.hidden = true;
        return;
      }
      activePhotoIndex = (index + photoUrls.length) % photoUrls.length;
      placeImage(mainPhoto, photoUrls[activePhotoIndex]);
      if (photoCounter) photoCounter.textContent = `${activePhotoIndex + 1} / ${photoUrls.length}`;
      thumbnailButtons.forEach((button, thumbIndex) => {
        const photoIndex = thumbIndex + 1;
        button.hidden = photoIndex >= photoUrls.length;
        if (button.hidden) return;
        placeImage(button, photoUrls[photoIndex]);
        button.setAttribute('aria-label', `Показать фото ${photoIndex + 1}`);
        button.setAttribute('aria-pressed', String(activePhotoIndex === photoIndex));
        button.classList.toggle('is-active', activePhotoIndex === photoIndex);
      });
      if (morePhotos) {
        const hiddenPhotoCount = Math.max(0, photoUrls.length - thumbnailButtons.length - 1);
        morePhotos.hidden = hiddenPhotoCount === 0;
        morePhotos.textContent = `+${hiddenPhotoCount}`;
        morePhotos.setAttribute('aria-label', `Показать ещё ${hiddenPhotoCount} фото`);
      }
    };
    previousPhoto?.addEventListener('click', () => showPhoto(activePhotoIndex - 1));
    nextPhoto?.addEventListener('click', () => showPhoto(activePhotoIndex + 1));
    thumbnailButtons.forEach((button, index) => button.addEventListener('click', () => showPhoto(index + 1)));
    morePhotos?.addEventListener('click', () => showPhoto(thumbnailButtons.length + 1));
    mainPhoto?.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      showPhoto(activePhotoIndex + (event.key === 'ArrowRight' ? 1 : -1));
    });
    const galleryControls = [previousPhoto, nextPhoto, ...thumbnailButtons, morePhotos].filter(Boolean);
    galleryControls.forEach((button) => { button.disabled = photoUrls.length < 2; });
    showPhoto(0);
    const details = document.createElement('section');
    details.className = 'analysis-grid';
    const decisionRow = $('.decision-row', container);
    const isPending = moderationCase.status === 'pending';
    const isPublished = ['approved', 'auto_approved'].includes(moderationCase.status);
    if (decisionRow) decisionRow.hidden = !isPending;
    const description = document.createElement('div');
    description.className = 'analysis-block analysis-block--description';
    const descriptionTitle = document.createElement('h2');
    descriptionTitle.className = 'section-title';
    descriptionTitle.textContent = 'Описание и сведения';
    const descriptionCard = document.createElement('div');
    descriptionCard.className = 'moderation-description__grid';
    const appendDescription = (title, text, modifier) => {
      if (!text?.trim()) return;
      const card = document.createElement('article');
      card.className = `moderation-description moderation-description--${modifier}`;
      const label = document.createElement('h3');
      label.className = 'moderation-description__title';
      label.textContent = title;
      const paragraph = document.createElement('p');
      paragraph.className = 'moderation-description__text';
      paragraph.textContent = text.trim();
      card.append(label, paragraph);
      descriptionCard.append(card);
    };
    appendDescription('Краткое описание', item.short_description, 'short');
    appendDescription('Полное описание', item.full_description, 'full');
    appendDescription('Причина продажи', item.sale_reason, 'reason');
    if (!descriptionCard.childElementCount) {
      appendDescription('Описание', 'Продавец не добавил описание.', 'short');
    }
    description.append(descriptionTitle, descriptionCard);
    details.append(description);
    const appendDataTable = (title, columns, rows, modifier) => {
      if (!rows.length) return;
      const section = document.createElement('section');
      section.className = `analysis-block moderation-data-table moderation-data-table--${modifier}`;
      const heading = document.createElement('h2');
      heading.className = 'section-title';
      heading.textContent = title;
      const wrapper = document.createElement('div');
      wrapper.className = 'moderation-data-table__scroll';
      const table = document.createElement('table');
      table.className = 'moderation-data-table__table';
      const thead = document.createElement('thead');
      const headerRow = document.createElement('tr');
      columns.forEach((column) => {
        const th = document.createElement('th');
        th.scope = 'col';
        th.textContent = column.label;
        headerRow.append(th);
      });
      thead.append(headerRow);
      const tbody = document.createElement('tbody');
      rows.forEach((row) => {
        const tr = document.createElement('tr');
        columns.forEach((column) => {
          const td = document.createElement('td');
          const value = row[column.key];
          td.textContent = value === undefined || value === null || value === ''
            ? '—'
            : column.money ? `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Number(value))} ₽` : column.format ? column.format(value) : String(value);
          if (column.money) td.className = 'moderation-data-table__money';
          tr.append(td);
        });
        tbody.append(tr);
      });
      table.append(thead, tbody);
      wrapper.append(table);
      section.append(heading, wrapper);
      details.append(section);
    };
    const appendKeyValueTable = (title, entries, modifier) => {
      const rows = [];
      for (let index = 0; index < entries.length; index += 2) {
        rows.push({
          label: entries[index][0], value: entries[index][1],
          second_label: entries[index + 1]?.[0] || '', second_value: entries[index + 1]?.[1] || '',
        });
      }
      appendDataTable(title, [
        { key: 'label', label: 'Параметр' }, { key: 'value', label: 'Значение' },
        { key: 'second_label', label: 'Параметр' }, { key: 'second_value', label: 'Значение' },
      ], rows, modifier);
    };
    appendKeyValueTable('Условия и характеристики', [
      ['Тип бизнеса', displayEnum(item.business_type)], ['Тип помещения', displayEnum(item.property_type)],
      ['Состояние помещения', displayEnum(item.property_condition)], ['Состав сделки', displayEnum(item.deal_composition)],
      ['Способ передачи', displayEnum(item.transfer_method)],
    ], 'listing');
    appendKeyValueTable('Данные продавца', [
      ['Продавец', item.seller_name], ['Статус продавца', displayEnum(item.seller_status)],
      ['ИНН', item.seller_inn], ['ОГРНИП', item.seller_ogrnip],
    ], 'seller');
    appendDataTable('Финансовые данные по месяцам', [
      { key: 'month', label: 'Месяц', format: (value) => {
        const [year, month] = String(value).split('-');
        return year && month ? new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(Number(year), Number(month) - 1, 1))) : value;
      } },
      { key: 'revenue', label: 'Выручка', money: true },
      { key: 'total_expenses', label: 'Расходы', money: true },
      { key: 'net_profit', label: 'Чистая прибыль', money: true },
    ], finances, 'finances');
    const equipmentRows = (Array.isArray(item.equipment_list) ? item.equipment_list : []).map((equipment) => ({
      ...equipment,
      equipment_condition: displayEnum(equipment.equipment_condition),
    }));
    appendDataTable('Оборудование', [
      { key: 'equipment_name', label: 'Наименование' },
      { key: 'equipment_brand', label: 'Марка / модель' },
      { key: 'equipment_condition', label: 'Состояние' },
      { key: 'equipment_purchase_year', label: 'Год покупки' },
      { key: 'equipment_value', label: 'Стоимость', money: true },
    ], equipmentRows, 'equipment');
    const staffRows = Array.isArray(item.staff_details) ? item.staff_details : [];
    appendDataTable('Состав команды', [
      { key: 'position', label: 'Должность' },
      { key: 'count', label: 'Количество' },
      { key: 'salary', label: 'Зарплата', money: true },
    ], staffRows, 'staff');
    const docLabels = {
      passport_copy_doc: 'Копия паспорта', tax_certificate_doc: 'Налоговая справка', income_statement_doc: 'Отчёт о доходах',
      lease_agreement_doc: 'Договор аренды', ownership_doc: 'Документ о собственности', evacuation_plan_doc: 'План эвакуации',
      fire_declaration_doc: 'Пожарная декларация', fire_service_contract_doc: 'Договор пожарного обслуживания',
      san_epid_conclusion: 'Санитарное заключение',
    };
    const documentFields = moderationCase.document_fields || [];
    if (documentFields.length) {
      const documents = document.createElement('section');
      documents.className = 'analysis-block';
      const heading = document.createElement('h2');
      heading.className = 'section-title';
      heading.textContent = 'Закрытые документы';
      const documentList = document.createElement('ul');
      documentFields.forEach((field) => {
        const entry = document.createElement('li');
        const link = document.createElement('a');
        link.href = '#';
        link.textContent = `Открыть: ${docLabels[field] || field}`;
        link.addEventListener('click', async (event) => {
          event.preventDefault();
          try { await openModerationDocument(moderationCase.id, field); }
          catch (error) { notify(error.message, 'error'); }
        });
        entry.append(link);
        documentList.append(entry);
      });
      documents.append(heading, documentList);
      details.append(documents);
    }
    const aiComment = aiReport.moderator_report?.comment
      || aiReport.moderator_report?.summary
      || aiReport.moderator_report?.conclusion;
    const reviewReasons = Array.isArray(aiReport.moderation_reasons) ? aiReport.moderation_reasons : [];
    const redFlags = Array.isArray(aiReport.red_flags) ? aiReport.red_flags : [];
    const photoReviews = Array.isArray(aiReport.content_moderation) ? aiReport.content_moderation : [];
    const failedChecks = Array.isArray(scriptsReport.consistency_report)
      ? scriptsReport.consistency_report.filter((check) => check.status !== 'ok')
      : [];
    const aiReview = document.createElement('section');
    aiReview.className = 'analysis-block ai-review';
    const aiReviewTitle = document.createElement('h2');
    aiReviewTitle.className = 'section-title';
    aiReviewTitle.textContent = 'Комментарий ИИ';
    const aiReviewCard = document.createElement('div');
    aiReviewCard.className = 'ai-review__card';
    const aiReviewStatus = document.createElement('span');
    aiReviewStatus.className = 'ai-review__status';
    const verificationBadge = document.createElement('span');
    verificationBadge.className = 'ai-review__verification';
    verificationBadge.textContent = `Уровень проверки: ${moderationCase.verification_level === 'deep' ? 'Углублённая' : 'Базовая'}`;
    const hasAiReport = Object.keys(aiReport).length > 0;
    const requiresReview = !hasAiReport || aiReport.moderation_status === 'requires_moderation'
      || reviewReasons.length > 0 || redFlags.length > 0
      || photoReviews.some((photo) => photo.status !== 'allowed') || failedChecks.length > 0;
    aiReviewStatus.classList.toggle('ai-review__status--clear', !requiresReview);
    aiReviewStatus.textContent = !hasAiReport ? 'Нет данных ИИ' : requiresReview ? 'Требуется проверка' : 'Замечаний не выявлено';
    const aiReviewText = document.createElement('p');
    aiReviewText.className = 'ai-review__text';
    aiReviewText.textContent = typeof aiComment === 'string' && aiComment.trim()
      ? aiComment.trim()
      : !hasAiReport
        ? 'Отчёт автоматической проверки отсутствует. Проверьте объявление и фотографии вручную перед принятием решения.'
        : requiresReview
        ? 'Автоматическая проверка обнаружила пункты, которые нужно сверить с объявлением и подтверждающими документами. Решение остаётся за модератором.'
        : 'Автоматическая проверка не обнаружила критичных несоответствий. Сверьте сведения и изображения с данными объявления перед принятием решения.';
    const aiExtraComments = [
      aiReport.comment,
      aiReport.full_comment,
      aiReport.ai_comment,
      aiReport.moderator_report?.comment,
      aiReport.moderator_report?.full_comment,
      aiReport.moderator_report?.detailed_comment,
      aiReport.moderator_report?.analysis,
    ].filter((comment, index, comments) => typeof comment === 'string' && comment.trim()
      && comment.trim() !== aiReviewText.textContent && comments.indexOf(comment) === index);
    if (aiExtraComments.length) {
      aiReviewText.textContent = aiExtraComments.map((comment) => comment.trim()).join('\n\n');
    }
    aiReviewCard.append(aiReviewStatus, verificationBadge, aiReviewText);
    aiReview.append(aiReviewTitle, aiReviewCard);
    details.prepend(aiReview);

    const analyticsInput = moderationCase.analytics_input || item.analytics_input || item;
    const scriptMetrics = scriptsReport.financial_metrics || {};
    const aiMetrics = { ...(aiReport.metrics_summary || {}), ...(aiReport.user_analytics || {}) };
    const riskLabel = { low: 'Низкий', moderate: 'Средний', high: 'Высокий', critical: 'Критический' };
    const registryReport = aiReport.registry_match_report || {};
    const registryStatusLabels = {
      verified: 'Подтверждён', unverified: 'Не подтверждён', skipped: 'Не запускалась',
      not_applicable: 'Не применяется', awaiting: 'Выполняется', timeout: 'Истекло время ожидания',
      error: 'Ошибка проверки', partial: 'Проверена частично', not_found: 'Запись не найдена',
    };
    const formatCheckName = (name = '') => name
      .replace(/^net_profit:/, 'Сверка прибыли · ').replace(/^expense_items:/, 'Сверка статей расходов · ')
      .replace(/^payroll:/, 'Сверка зарплат · ').replace(/^orders_revenue:/, 'Сверка выручки по заказам · ')
      .replace(/:(\d{4}-\d{2})$/, ' · $1');
    const formatCheckEvidence = (evidence = '') => {
      let match = evidence.match(/financial equation differs by over 5% in (\d{4}-\d{2})/i);
      if (match) return `За ${match[1]} расхождение формулы «выручка − расходы = прибыль» превышает 5%.`;
      match = evidence.match(/expense categories differ by over 10% in (\d{4}-\d{2})/i);
      if (match) return `За ${match[1]} сумма расходов по статьям отличается от общих расходов более чем на 10%.`;
      match = evidence.match(/estimated payback is under six months/i);
      if (match) return 'Расчётный срок окупаемости ниже шести месяцев — требуется ручная сверка цены и прибыли.';
      match = evidence.match(/all monthly revenue values are multiples of 10000/i);
      if (match) return 'Все суммы выручки округлены до десятков тысяч — запросите подтверждающие данные.';
      return evidence;
    };
    const autoPublicationReasons = [];
    const addAutoPublicationReason = (reason) => {
      if (reason && !autoPublicationReasons.includes(reason)) autoPublicationReasons.push(reason);
    };
    const riskRatingLabels = { low: 'низкий', moderate: 'умеренный', high: 'высокий', critical: 'критический' };
    if (aiReport.moderation_status !== 'auto_ok') {
      addAutoPublicationReason('AI не выдал разрешение на автоматическую публикацию.');
    }
    if (aiReport.verification_level !== 'basic') {
      addAutoPublicationReason('AI назначил углублённый уровень проверки; для автопубликации допустим только базовый.');
    }
    if (aiReport.red_flag_rating !== 'low') {
      const rating = riskRatingLabels[aiReport.red_flag_rating] || aiReport.red_flag_rating || 'не определён';
      addAutoPublicationReason(`Уровень риска AI — ${rating}${Number.isFinite(Number(aiReport.red_flag_score)) ? ` (балл ${aiReport.red_flag_score})` : ''}; для автопубликации нужен низкий риск.`);
    }
    redFlags.forEach((flag) => {
      if (!flag || typeof flag !== 'object') return;
      const code = flag.code ? `${flag.code}: ` : '';
      addAutoPublicationReason(`AI отметил риск ${code}${flag.evidence || flag.description || 'требуется проверить замечание AI.'}`);
    });
    reviewReasons.forEach((reason) => {
      if (typeof reason === 'string' && reason.trim()) {
        addAutoPublicationReason(`AI запросил ручную проверку: ${reason.trim()}.`);
      }
    });
    if (!photoReviews.length || photoReviews.some((photo) => photo?.status !== 'allowed')) {
      const flaggedPhotos = photoReviews.filter((photo) => photo && photo.status !== 'allowed');
      if (flaggedPhotos.length) {
        flaggedPhotos.forEach((photo, index) => addAutoPublicationReason(
          `Фото ${index + 1}: ${photo.reason || `статус проверки «${photo.status || 'не указан'}»; требуется ручная оценка.`}`,
        ));
      } else {
        addAutoPublicationReason('Нет полного успешного отчёта по фотографиям; автоматическая публикация невозможна.');
      }
    }
    if (!Array.isArray(scriptsReport.consistency_report) || !scriptsReport.consistency_report.length) {
      addAutoPublicationReason('Нет полного отчёта скриптовой проверки финансовой согласованности.');
    }
    failedChecks.forEach((check) => {
      const checkName = formatCheckName(check.check || 'Проверка согласованности данных');
      const difference = Number(check.difference);
      const allowed = Number(check.allowed_difference);
      const evidence = Number.isFinite(difference) && Number.isFinite(allowed)
        ? `расхождение ${formatMoney(difference)} превышает допустимое ${formatMoney(allowed)}`
        : formatCheckEvidence(check.details || 'проверка не пройдена');
      addAutoPublicationReason(`Скриптовая проверка «${checkName}»: ${evidence}.`);
    });
    if (documentFields.length) {
      const names = documentFields.map((field) => docLabels[field] || field).join(', ');
      addAutoPublicationReason(`Приложены закрытые документы (${names}); их содержание и принадлежность нужно проверить человеку.`);
    }
    if (item.seller_status === 'ip' && registryReport.status !== 'verified') {
      addAutoPublicationReason(`Проверка продавца по ЕГРИП не подтверждена (статус: ${registryStatusLabels[registryReport.status] || registryReport.status || 'нет данных'}).`);
    }
    if (autoPublicationReasons.length) {
      const explanation = document.createElement('section');
      explanation.className = 'analysis-block auto-publication-reasons';
      explanation.setAttribute('aria-labelledby', 'auto-publication-reasons-title');
      const explanationTitle = document.createElement('h2');
      explanationTitle.className = 'section-title';
      explanationTitle.id = 'auto-publication-reasons-title';
      explanationTitle.textContent = 'Почему объявление не опубликовано автоматически';
      const explanationIntro = document.createElement('p');
      explanationIntro.className = 'auto-publication-reasons__intro';
      explanationIntro.textContent = 'Для автоматической публикации должны одновременно пройти все проверки. Сейчас этому мешают:';
      const explanationList = document.createElement('ul');
      explanationList.className = 'auto-publication-reasons__list';
      autoPublicationReasons.forEach((reason) => {
        const entry = document.createElement('li');
        entry.textContent = reason;
        explanationList.append(entry);
      });
      explanation.append(explanationTitle, explanationIntro, explanationList);
      aiReview.after(explanation);
    }
    const scriptSummary = {
      ...(scriptsReport.revenue_trend ? { revenue_trend: scriptsReport.revenue_trend } : {}),
      ...scriptMetrics,
      ...(Array.isArray(scriptsReport.consistency_report) ? {
        consistency_report: scriptsReport.consistency_report.map((check) => ({
          check: formatCheckName(check.check),
          status: check.status,
          difference: check.difference,
          allowed_difference: check.allowed_difference,
        })),
      } : {}),
    };
    const aiSummary = {
      moderation_status: aiReport.moderation_status,
      red_flag_rating: riskLabel[aiReport.red_flag_rating] || aiReport.red_flag_rating,
      red_flag_score: aiReport.red_flag_score,
      verification_level: aiReport.verification_level === 'deep' ? 'Углублённая' : aiReport.verification_level === 'basic' ? 'Базовая' : undefined,
      review_required: aiReport.moderator_report?.review_required,
    };
    const aiRiskDetails = (aiReport.red_flags || []).map((flag) => ({
      code: flag.code, severity: riskLabel[flag.severity] || flag.severity, evidence: flag.evidence || flag.description,
    }));
    const photoSummary = photoReviews.map((photo, index) => ({
      photo_number: index + 1,
      category: photo.category === 'none' ? 'Нарушений не выявлено' : photo.category,
      status: photo.status,
      confidence: photo.confidence,
    }));
    const identityCheck = registryReport.identity_check || {};
    const registrySummary = {
      status: registryStatusLabels[registryReport.status] || registryReport.status || 'Не указано',
      reason: registryReport.reason || (registryReport.status === 'skipped' && item.seller_status === 'ip'
        ? 'Проверка ИП не запустилась. Для автоматического запроса нужны статус «ИП», заполненные ФИО и ИНН, прошедший проверку контрольной суммы.'
        : registryReport.status === 'skipped'
          ? 'Продавец указан как самозанятый. Проверка ЕГРИП предназначена для ИП, поэтому для этого объявления она не применяется.'
          : undefined),
      ...(identityCheck.fio_match !== undefined ? { fio_match: identityCheck.fio_match } : {}),
      ...(identityCheck.inn_match !== undefined ? { inn_match: identityCheck.inn_match } : {}),
      ...(identityCheck.business_status_match !== undefined ? { business_status_match: identityCheck.business_status_match } : {}),
      ...(identityCheck.document_downloaded !== undefined ? { document_downloaded: identityCheck.document_downloaded } : {}),
      ...(identityCheck.verified !== undefined ? { verified: identityCheck.verified } : {}),
    };
    const priceAndForecast = {
      ...(aiReport.price_assessment || {}),
      ...(aiReport.forecast || {}),
    };
    const reportSections = [
      makeReportSection('Параметры объявления', analyticsInput, 'report-section--inputs'),
      makeReportSection('Финансовый анализ и сверки', scriptSummary, 'report-section--scripts'),
      makeReportSection('Краткий вывод AI', aiSummary, 'report-section--ai'),
      makeReportSection('Финансовые показатели AI', aiMetrics, 'report-section--ai-metrics'),
      makeReportSection('Риски и основания', { red_flags: aiRiskDetails, moderation_reasons: reviewReasons }, 'report-section--risks'),
      makeReportSection('Проверка фотографий', { content_moderation: photoSummary }, 'report-section--photos'),
      makeReportSection('Проверка по реестру', registrySummary, 'report-section--registry'),
      makeReportSection('Оценка цены и прогноз', priceAndForecast, 'report-section--forecast'),
      makeReportCharts(scriptsReport, item),
    ].filter(Boolean);
    reportSections.forEach((section) => {
      const disclosure = document.createElement('details'); disclosure.className = 'report-disclosure';
      disclosure.classList.toggle('report-disclosure--ai', section.classList.contains('report-section--ai'));
      disclosure.classList.toggle('report-disclosure--charts', section.classList.contains('report-charts'));
      disclosure.open = section.classList.contains('report-section--ai') || section.classList.contains('report-section--registry');
      const summary = document.createElement('summary');
      summary.textContent = section.querySelector('.section-title')?.textContent || 'Итоговые графики аналитики';
      section.querySelector('.section-title')?.remove(); disclosure.append(summary, section); details.append(disclosure);
    });

    const reasonLabels = {
      'FIN-001': 'Чистая прибыль выше указанной выручки',
      'FIN-002': 'Не сходится расчёт выручки, расходов и прибыли',
      'FIN-003': 'Состав расходов не совпадает с общей суммой',
      'FIN-004': 'Не совпадают суммы по отдельным статьям расходов',
      'FIN-005': 'Окупаемость требует дополнительной проверки',
      'DOC-001': 'Не приложены подтверждающие документы',
      'DOC-002': 'Приложенные документы отсутствуют или не читаются',
      'REG-001': 'Не удалось подтвердить данные продавца по реестру',
      'CNT-001': 'В изображении обнаружено возможное нарушение правил',
      photo_review_required: 'Не все фотографии прошли автоматическую проверку',
      ai_service_unavailable: 'Автоматический анализ временно недоступен',
      registry_identity_unverified: 'Не удалось автоматически подтвердить данные продавца',
    };
    const reasonDetails = new Map();
    redFlags.forEach((flag) => {
      if (flag?.code) reasonDetails.set(flag.code, flag.evidence || flag.description || 'Подробности проверки не предоставлены.');
    });
    const issueItems = [];
    reviewReasons.forEach((reason) => {
      if (typeof reason !== 'string' || !reason.trim()) return;
      const match = reason.match(/\b(?:FIN|DOC|REG|CNT)-\d{3}\b/);
      const code = match?.[0];
      issueItems.push({
        title: (code && reasonLabels[code]) || reasonLabels[reason] || code || 'Причина ручной проверки',
        code: code || (reasonLabels[reason] ? 'Проверить вручную' : ''),
      detail: formatCheckEvidence((code && reasonDetails.get(code)) || (reasonLabels[reason]
          ? 'Автоматическая проверка не смогла подтвердить соответствующие данные; сопоставьте их с объявлением и документами.'
        : code ? reason.replace(code, '').replace(/^\s*[:—-]\s*/, '').trim() : reason)),
      });
    });
    redFlags.forEach((flag) => {
      if (!flag?.code || reviewReasons.some((reason) => typeof reason === 'string' && reason.includes(flag.code))) return;
      issueItems.push({
        title: reasonLabels[flag.code] || flag.code,
        code: flag.code,
      detail: formatCheckEvidence(flag.evidence || flag.description || 'Подробности проверки не предоставлены.'),
      });
    });
    photoReviews.filter((photo) => photo && photo.status !== 'allowed').forEach((photo) => {
      const categoryLabels = {
        weapons: 'Возможное изображение оружия', narcotics: 'Возможное изображение запрещённых веществ',
        nsfw: 'Возможный откровенный контент', alcohol_tobacco_main_subject: 'Алкоголь или табак — главный предмет изображения',
        documents_personal_data: 'На изображении могут быть персональные данные', third_party_faces: 'На изображении обнаружено лицо третьего лица',
        other_platform_watermark: 'На изображении заметен водяной знак другой платформы', counterfeit_brand: 'Возможны признаки контрафактного бренда',
        prohibited_activity: 'Возможное изображение запрещённой деятельности', uncertain: 'Результат проверки изображения неоднозначен',
      };
      let photoName = '';
      try { photoName = new URL(photo.image_path, location.origin).pathname.split('/').pop(); } catch { /* Ignore invalid image paths. */ }
      issueItems.push({
        title: categoryLabels[photo.category] || 'Требуется проверка фотографии',
        code: photo.status === 'blocked' ? 'Заблокировано ИИ' : 'Проверить вручную',
        detail: [photo.reason || 'Модель не предоставила пояснение к результату проверки.', photoName ? `Фото: ${photoName}` : ''].filter(Boolean).join(' '),
      });
    });
    failedChecks.forEach((check) => issueItems.push({
      title: formatCheckName(check.check || 'Проверка согласованности данных'),
      code: 'Скриптовая проверка',
      detail: check.difference
        ? `Расхождение: ${formatMoney(check.difference)}. Допустимое значение: ${formatMoney(check.allowed_difference || 0)}.`
        : formatCheckEvidence(check.details || 'Проверка обнаружила несоответствие.'),
    }));
    const uniqueIssues = [...new Map(issueItems.map((issue) => [
      `${issue.code}|${issue.title}|${issue.detail}`, issue,
    ])).values()];
    if (issueItems.length) {
      const issues = document.createElement('section');
      issues.className = 'analysis-block moderation-issues';
      const issuesTitle = document.createElement('h2');
      issuesTitle.className = 'section-title';
      issuesTitle.textContent = 'Подробные пояснения к ошибкам';
      const issueList = document.createElement('div');
      issueList.className = 'moderation-issues__list';
      uniqueIssues.forEach((issue) => {
        const card = document.createElement('article');
        card.className = 'moderation-issue';
        const heading = document.createElement('h3');
        heading.className = 'moderation-issue__title';
        heading.textContent = issue.title;
        const code = document.createElement('span');
        code.className = 'moderation-issue__code';
        code.textContent = issue.code || 'Проверка';
        const explanation = document.createElement('p');
        explanation.className = 'moderation-issue__detail';
        explanation.textContent = issue.detail;
        card.append(heading, code, explanation);
        issueList.append(card);
      });
      issues.append(issuesTitle, issueList);
      details.append(issues);
    }
    const blockSeller = document.createElement('button');
    blockSeller.type = 'button';
    blockSeller.textContent = 'Добавить продавца в чёрный список';
    blockSeller.addEventListener('click', async () => {
      const reason = prompt('Укажите причину блокировки:');
      if (!reason || reason.trim().length < 3) return;
      try {
        await addToBlacklist(moderationCase.seller_id, reason.trim());
        notify('Продавец заблокирован, его объявления будут сняты с каталога.');
        location.href = 'blacklist.html';
      } catch (error) { notify(error.message, 'error'); }
    });
    details.append(blockSeller);
    if (isPublished) {
      const removeButton = document.createElement('button');
      removeButton.type = 'button';
      removeButton.className = 'moderator-remove-listing';
      removeButton.textContent = 'Снять объявление с каталога';
      removeButton.addEventListener('click', async () => {
        const reason = prompt('Укажите причину снятия объявления:');
        if (!reason || reason.trim().length < 3) return;
        removeButton.disabled = true;
        try {
          await removeFromCatalog(moderationCase.listing_id, reason.trim());
          notify('Команда на снятие с каталога отправлена.');
          location.href = 'moderation-queue.html';
        } catch (error) {
          notify(error.message, 'error');
          removeButton.disabled = false;
        }
      });
      details.append(removeButton);
    } else if (moderationCase.status === 'removed') {
      const removed = document.createElement('p');
      removed.textContent = `Объявление снято с каталога: ${moderationCase.decision_reason || 'причина не указана'}`;
      details.append(removed);
    }
    container.insertBefore(details, $('.decision-row', container));
    const buttons = isPending ? $$('.decision-row .decision') : [];
    buttons.forEach((button) => button.addEventListener('click', async () => {
      const approve = !button.classList.contains('decision--reject');
      const reason = approve ? null : prompt('Укажите безопасную для продавца причину отклонения:');
      if (!approve && (!reason || reason.trim().length < 3)) return;
      try {
        const verificationLevel = button.classList.contains('decision--outline') ? 'deep' : 'basic';
        // Кнопка «С глубокой проверкой» имеет класс decision--outline (см. moderation-detail.html).
        await decideModerationCase(id, approve ? 'approve' : 'reject', reason?.trim(), verificationLevel);
        notify(approve ? 'Объявление одобрено.' : 'Объявление отклонено.');
        location.href = 'moderation-queue.html';
      } catch (error) {
        notify(error.message, 'error');
      }
    }));
  } catch (error) {
    container?.replaceChildren(emptyState(`Не удалось загрузить объявление: ${error.message}`, 'Вернуться в очередь', 'moderation-queue.html'));
    notify(error.message, 'error');
  }
}

function profileName(user) {
  return [user.first_name, user.patronymic, user.last_name].filter(Boolean).join(' ');
}

function showProfileDialog(user) {
  let dialog = $('.miero-dialog');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.className = 'miero-dialog';
    document.body.append(dialog);
  }
  dialog.innerHTML = `
    <form method="dialog" class="miero-profile-form">
      <h2>Редактировать профиль</h2>
      <label>Имя<input name="first_name" required maxlength="100"></label>
      <label>Фамилия<input name="last_name" required maxlength="100"></label>
      <label>Отчество<input name="patronymic" maxlength="100"></label>
      <label>Телефон<input name="phone" required minlength="5" maxlength="32"></label>
      <label>О себе<textarea name="business_description" maxlength="200" rows="3"></textarea></label>
      <div class="miero-dialog__actions"><button type="button" data-close>Отмена</button><button type="submit">Сохранить</button></div>
    </form>`;
  const form = $('form', dialog);
  for (const name of ['first_name', 'last_name', 'patronymic', 'phone', 'business_description']) {
    const field = form.elements.namedItem(name);
    if (field) field.value = user[name] || '';
  }
  $('[data-close]', dialog).addEventListener('click', () => dialog.close());
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = new FormData(form);
    try {
      loadedUser = await updateProfile(Object.fromEntries(values.entries()));
      applyProfile(loadedUser);
      dialog.close();
      notify('Профиль обновлён.');
    } catch (error) {
      notify(error.message, 'error');
    }
  }, { once: true });
  dialog.showModal();
}

function applyProfile(user) {
  $('main.profile')?.removeAttribute('aria-busy');
  const name = profileName(user) || user.email || 'Профиль';
  $$('.hero__name, .hero__user h1, .profile__name').forEach((element) => { element.textContent = name; });
  const contacts = $$('.hero__contacts a');
  const email = contacts.find((element) => element.href.startsWith('mailto:'));
  const phone = contacts.find((element) => element.href.startsWith('tel:'));
  if (email) { email.textContent = user.email; email.href = `mailto:${user.email}`; email.hidden = false; }
  if (phone && user.phone) { phone.textContent = user.phone; phone.href = `tel:${user.phone}`; phone.hidden = false; }
  const avatar = $('.avatar__img');
  if (avatar) {
    let avatarUrl = null;
    try { if (user.avatar) avatarUrl = new URL(user.avatar, location.href); } catch { /* Keep the placeholder for invalid URLs. */ }
    const useAvatar = avatarUrl && avatarUrl.origin === location.origin && ['http:', 'https:'].includes(avatarUrl.protocol)
      && /^\/public\/avatars\/[a-f0-9]{32}\.png$/.test(avatarUrl.pathname);
    avatar.classList.toggle('placeholder', !useAvatar);
    avatar.style.backgroundImage = useAvatar ? `url("${avatarUrl.href}")` : '';
    avatar.style.backgroundSize = 'cover';
    avatar.style.backgroundPosition = 'center';
  }
  const about = $('.about__text');
  if (about) about.textContent = user.business_description || 'Описание пока не добавлено.';
  $$('[role="switch"][name]').forEach((input) => {
    if (Object.hasOwn(user.notification_preferences || {}, input.name)) {
      input.checked = Boolean(user.notification_preferences[input.name]);
    }
  });
  $$('.settings').forEach((section) => { section.hidden = false; });
  $$('[role="switch"][name]').forEach((input) => { input.disabled = false; });
}

async function loadProfile() {
  const profileRoot = $('main.profile');
  const listingContainer = $('.profile .listings');
  listingContainer?.replaceChildren(emptyState('Загрузка объявлений…'));
  $$('.hero__name, .hero__user h1, .profile__name').forEach((element) => { element.textContent = 'Загрузка профиля…'; });
  $$('.hero__contacts a').forEach((element) => { element.hidden = true; });
  if ($('.about__text')) $('.about__text').textContent = '';
  $$('.settings').forEach((section) => { section.hidden = true; });
  $$('[role="switch"][name]').forEach((input) => { input.disabled = true; });
  profileRoot?.setAttribute('aria-busy', 'true');
  try {
    loadedUser = await resolveCurrentUser();
    if (!loadedUser) {
      throw new Error('Сессия не найдена. Войдите, чтобы открыть профиль.');
    }
    if (pageName() === 'moderator-profile.html' && loadedUser.role !== 'moderator') {
      profileRoot?.replaceChildren(emptyState('Эта страница доступна только модератору.', 'Перейти в профиль', 'profile.html'));
      return;
    }
    applyProfile(loadedUser);
    const avatarButton = $('.avatar__edit');
    avatarButton?.addEventListener('click', () => {
      const picker = document.createElement('input');
      picker.type = 'file';
      picker.accept = 'image/jpeg,image/png,image/webp';
      picker.hidden = true;
      document.body.append(picker);
      picker.addEventListener('change', async () => {
        const [file] = picker.files || [];
        picker.remove();
        if (!file) return;
        if (file.size > 5 * 1024 * 1024) {
          notify('Размер фотографии не должен превышать 5 МБ.', 'error');
          return;
        }
        avatarButton.disabled = true;
        try {
          loadedUser = await uploadAvatar(file);
          applyProfile(loadedUser);
          notify('Фото профиля обновлено.');
        } catch (error) {
          notify(`Не удалось обновить фото: ${error.message}`, 'error');
        } finally {
          avatarButton.disabled = false;
        }
      }, { once: true });
      picker.addEventListener('cancel', () => picker.remove(), { once: true });
      picker.click();
    });
    const edit = $('.hero__edit, .profile-edit');
    edit?.addEventListener('click', () => showProfileDialog(loadedUser));
    $$('[role="switch"][name]').forEach((input) => input.addEventListener('change', async () => {
      const preferences = { ...(loadedUser.notification_preferences || {}) };
      preferences[input.name] = input.checked;
      try {
        loadedUser = await updateProfile({ notification_preferences: preferences });
        notificationPreferences = loadedUser.notification_preferences || preferences;
        updateNotificationBadges();
        renderNotificationPanel();
      } catch (error) {
        input.checked = !input.checked;
        notify(error.message, 'error');
      }
    }));
    if (pageName() === 'profile.html') await loadOwnListings();
  } catch (error) {
    profileRoot?.replaceChildren(emptyState('Войдите, чтобы открыть личный кабинет.', 'Войти', 'login.html'));
    notify(`Не удалось загрузить профиль: ${error.message}`, 'error');
  }
}

async function loadMessages() {
  // Conversation UI is owned by /js/messages.js; do not attach a second set of handlers here.
}

function pageName() {
  return location.pathname.split('/').pop() || 'index.html';
}

function bindGlobalUi() {
  document.addEventListener('click', (event) => {
    const avatar = event.target.closest('#conversation-list .conversation-avatar');
    const userId = avatar?.closest('.conversation-link')?.dataset.participantId;
    if (!avatar || !/^[0-9a-f-]{36}$/i.test(String(userId || ''))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    location.href = `public-profile.html?id=${encodeURIComponent(userId)}`;
  }, true);
  document.addEventListener('click', async (event) => {
    const editProfile = event.target.closest('[data-edit-profile]');
    if (!editProfile) return;
    event.preventDefault();
    editProfile.disabled = true;
    try {
      loadedUser = loadedUser || await resolveCurrentUser();
      if (!loadedUser) {
        sessionStorage.setItem('mieroventure.redirect', 'profile.html');
        location.href = 'login.html';
        return;
      }
      showProfileDialog(loadedUser);
    } catch (error) {
      notify(`Не удалось открыть редактирование профиля: ${error.message}`, 'error');
    } finally {
      editProfile.disabled = false;
    }
  });
  $('.header__toggle')?.addEventListener('click', (event) => {
    const button = event.currentTarget;
    const nav = $('.header__nav');
    const open = nav?.classList.toggle('is-open') || false;
    button.setAttribute('aria-expanded', String(open));
  });
  $$('a[href="#"]').forEach((link) => link.addEventListener('click', (event) => event.preventDefault()));
  $$('a.nav__link').forEach((link) => {
    if ($('.nav__text', link)?.textContent.includes('Сообщения')) {
      link.href = loadedUser?.role === 'moderator' ? 'moderator-messages.html' : 'messages.html';
    }
  });
  document.addEventListener('change', (event) => {
    const target = event.target;
    if (target.matches('input[type="file"]')) {
      const label = target.closest('.upload')?.querySelector('.upload__text');
      if (label) label.textContent = target.files?.length > 1 ? `Выбрано файлов: ${target.files.length}` : target.files?.[0]?.name || 'Загрузить файл';
    }
    if (!target.matches('.dropdown__list input') || target.closest('.catalog-form')) return;
    const dropdown = target.closest('details.dropdown');
    if (!dropdown) return;
    const value = $('.dropdown__value', dropdown);
    if (!value) return;
    const selected = $$('input:checked', dropdown).filter((input) => input.value !== 'all');
    value.textContent = selected.map((input) => input.dataset.short || $('span:last-child', input.closest('.option'))?.textContent.trim()).filter(Boolean).join(', ') || 'Выберите из списка';
  });
  document.addEventListener('click', (event) => {
    const apply = event.target.closest('.dropdown__apply');
    if (apply) apply.closest('details.dropdown')?.removeAttribute('open');
  });
  document.addEventListener('click', (event) => {
    const favorite = event.target.closest('.card__fav, .listing__fav, .summary__fav, .business-offer__favorite');
    if (favorite) {
      event.preventDefault();
      event.stopPropagation();
      if (pageName() === 'listing.html' && !loadedUser) {
        location.href = 'registration.html';
        return;
      }
      const card = favorite.closest('[data-listing-id]');
      const id = favorite.dataset.listingId || card?.dataset.listingId;
      if (!id) {
        event.preventDefault();
        return notify('Это предложение не связано с опубликованным объявлением.', 'error');
      }
      const active = !favoriteIds().includes(String(id));
      saveFavorite(id, active);
      updateIconFavorite(favorite, active);
      if (!active && (favorite.dataset.favoriteMode === 'true' || ['favorites.html', 'moderator-favorites.html'].includes(pageName()))) {
        card?.remove();
        const favoritesContainer = $('.favorites .listings');
        if (favoritesContainer && !$('[data-listing-id]', favoritesContainer)) {
          favoritesContainer.replaceChildren(emptyState('В избранном пока нет объявлений.', 'Открыть каталог', 'catalog.html'));
        }
      }
    }
  });
  const logoutLink = $('[data-logout]');
  logoutLink?.addEventListener('click', async (event) => {
    event.preventDefault();
    logoutLink.disabled = true;
    try {
      await logout();
      location.href = 'index.html';
    } catch (error) {
      logoutLink.disabled = false;
      notify(`Не удалось завершить сеанс: ${error.message}`, 'error');
    }
  });
}

async function bindBlacklist() {
  const list = $('.blacklist__list');
  if (!list) return;
  const search = $('.bl-search__input');
  const found = $('.bl-found');
  const banForm = $('.bl-add');
  let entries = [];
  const directorySearch = $('.bl-directory__input');
  const directoryResults = $('.bl-directory__results');
  const directoryStatus = $('.bl-directory__status');
  let directoryTimer = null;
  let directoryRequest = 0;
  const renderDirectory = (users) => {
    if (!directoryResults) return;
    directoryResults.replaceChildren();
    if (!users.length) {
      const empty = document.createElement('li');
      empty.className = 'bl-directory__empty';
      empty.textContent = 'Пользователи не найдены.';
      directoryResults.append(empty);
      return;
    }
    users.forEach((user) => {
      const row = document.createElement('li');
      row.className = 'bl-directory__result';
      const info = document.createElement('div');
      info.className = 'bl-directory__info';
      const name = document.createElement('strong');
      name.textContent = [user.last_name, user.first_name, user.patronymic].filter(Boolean).join(' ') || 'Пользователь';
      const contact = document.createElement('span');
      contact.textContent = [user.email, user.phone].filter(Boolean).join(' · ');
      const id = document.createElement('small');
      id.textContent = user.user_id;
      info.append(name, contact, id);
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'bl-directory__select';
      if (user.is_blacklisted) {
        action.textContent = 'Уже заблокирован';
        action.disabled = true;
      } else {
        action.textContent = 'Выбрать';
        action.addEventListener('click', () => {
          const userIdInput = banForm?.elements.namedItem('user_id');
          if (userIdInput) userIdInput.value = user.user_id;
          banForm?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          banForm?.elements.namedItem('reason')?.focus({ preventScroll: true });
          notify(`Выбран пользователь: ${name.textContent}. Укажите причину и подтвердите блокировку.`);
        });
      }
      row.append(info, action);
      directoryResults.append(row);
    });
  };
  $('.bl-directory__search')?.addEventListener('submit', (event) => event.preventDefault());
  directorySearch?.addEventListener('input', () => {
    clearTimeout(directoryTimer);
    const query = directorySearch.value.trim().replace(/\s+/g, ' ');
    const requestId = ++directoryRequest;
    if (query.length < 2) {
      directoryStatus.textContent = query ? 'Введите не менее 2 символов.' : '';
      directoryResults?.replaceChildren();
      return;
    }
    directoryStatus.textContent = 'Ищем пользователей…';
    directoryTimer = setTimeout(async () => {
      try {
        const users = asItems(await searchModerationUsers(query));
        if (requestId !== directoryRequest) return;
        directoryStatus.textContent = `Найдено аккаунтов: ${users.length}${users.length === 25 ? ' (показано до 25 результатов)' : ''}`;
        renderDirectory(users);
      } catch (error) {
        if (requestId !== directoryRequest) return;
        directoryStatus.textContent = error.status === 403
          ? 'Поиск доступен только модератору.'
          : `Не удалось выполнить поиск: ${error.message}`;
        directoryResults?.replaceChildren();
      }
    }, 250);
  });
  const render = () => {
    const query = search?.value.trim().toLocaleLowerCase('ru-RU').replace(/\s+/g, ' ') || '';
    const normalizePhoneDigits = (value) => {
      const digits = String(value || '').replace(/\D/g, '');
      return digits.length === 11 && /^[78]/.test(digits) ? digits.slice(1) : digits;
    };
    const queryDigits = normalizePhoneDigits(query);
    const queryTerms = query.split(' ').filter(Boolean);
    const filtered = entries.filter((entry) => {
      const fullName = [entry.last_name, entry.first_name, entry.patronymic].filter(Boolean).join(' ');
      const searchable = [
        fullName,
        entry.first_name,
        entry.last_name,
        entry.patronymic,
        entry.email,
        entry.phone,
        entry.user_id,
        entry.reason,
      ].filter(Boolean).join(' ').toLocaleLowerCase('ru-RU').replace(/\s+/g, ' ');
      const searchableDigits = normalizePhoneDigits(entry.phone);
      return !query || queryTerms.every((term) => searchable.includes(term))
        || (queryDigits.length > 0 && searchableDigits.includes(queryDigits));
    });
    list.replaceChildren();
    if (found) found.textContent = `Найдено: ${filtered.length}`;
    if (!filtered.length) {
      const empty = document.createElement('li');
      empty.append(emptyState(query ? 'Совпадений не найдено.' : 'Чёрный список пуст.'));
      list.append(empty);
      return;
    }
    filtered.forEach((entry) => {
      const item = document.createElement('li');
      const card = document.createElement('article');
      card.className = 'user-card';
      const avatar = document.createElement('div');
      avatar.className = 'user-card__avatar';
      avatar.setAttribute('aria-hidden', 'true');
      const info = document.createElement('div');
      info.className = 'user-card__info';
      const name = document.createElement('h2');
      name.className = 'user-card__name';
      name.textContent = [entry.last_name, entry.first_name, entry.patronymic].filter(Boolean).join(' ') || 'Пользователь';
      const reason = document.createElement('p');
      reason.className = 'user-card__contacts';
      reason.textContent = [entry.email, entry.phone, `Причина: ${entry.reason}`].filter(Boolean).join(' · ');
      info.append(name, reason);
      const idBlock = document.createElement('dl');
      idBlock.className = 'user-card__id';
      const term = document.createElement('dt');
      term.textContent = 'ID пользователя';
      const value = document.createElement('dd');
      value.textContent = entry.user_id;
      idBlock.append(term, value);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'user-card__btn user-card__btn--outline';
      button.textContent = 'Разблокировать';
      button.addEventListener('click', async () => {
        try {
          await removeFromBlacklist(entry.user_id);
          entries = entries.filter((row) => row.user_id !== entry.user_id);
          render();
          notify('Пользователь разблокирован. Объявления остаются снятыми с каталога.');
        } catch (error) { notify(error.message, 'error'); }
      });
      card.append(avatar, info, idBlock, button);
      item.append(card);
      list.append(item);
    });
  };
  $('.bl-search')?.addEventListener('submit', (event) => event.preventDefault());
  search?.addEventListener('input', render);
  banForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = new FormData(banForm);
    const userId = String(data.get('user_id') || '').trim();
    const reason = String(data.get('reason') || '').trim();
    try {
      await addToBlacklist(userId, reason);
      banForm.reset();
      entries = await getBlacklist();
      render();
      notify('Пользователь заблокирован, его объявления будут сняты с каталога.');
    } catch (error) { notify(error.message, 'error'); }
  });
  try {
    entries = await getBlacklist();
    render();
  } catch (error) {
    list.replaceChildren();
    const item = document.createElement('li');
    item.append(emptyState(`Не удалось загрузить чёрный список: ${error.message}`));
    list.append(item);
  }
}

async function bindHome() {
  const homeUser = await resolveHomeUser();
  applyHomeAccountState(homeUser);
  const grid = $('.offers .business-grid');
  if (!grid) return;
  try {
    const template = $('.business-offer', grid);
    grid.replaceChildren(emptyState('Загрузка предложений…'));
    const rows = asItems(await search({ limit: 3, sort: 'newest' })).slice(0, 3);
    if (!rows.length) {
      const empty = emptyState('Новые предложения появятся здесь после публикации объявлений.', 'Открыть каталог', homeUser ? 'catalog.html' : 'login.html');
      const emptyLink = $('a', empty);
      if (emptyLink) {
        emptyLink.dataset.authDestination = 'catalog.html';
        emptyLink.dataset.homeAuthenticated = String(Boolean(homeUser));
      }
      grid.replaceChildren(empty);
      return;
    }
    grid.replaceChildren();
    rows.forEach((item) => {
      const card = template.cloneNode(true);
      card.dataset.listingId = item.listing_id;
      $('.business-offer__title', card).textContent = item.business_name || 'Бизнес на продаже';
      $('.business-offer__meta', card).textContent = [item.location?.city, displayEnum(item.business_type)].filter(Boolean).join(' · ');
      const finances = item.monthly_financials || [];
      const averageProfit = finances.length
        ? finances.reduce((sum, row) => sum + Number(row.net_profit || 0), 0) / finances.length
        : undefined;
      const paybackMonths = Number(item.sale_price) > 0 && Number(averageProfit) > 0
        ? Number(item.sale_price) / Number(averageProfit)
        : undefined;
      const values = $$('.business-offer__stat .business-offer__value', card);
      if (values[0]) values[0].textContent = formatMoney(item.sale_price);
      if (values[1]) values[1].textContent = averageProfit === undefined ? 'Нет данных' : `${formatMoney(averageProfit)} / мес.`;
      if (values[2]) values[2].textContent = paybackMonths === undefined ? 'Нет данных' : `${paybackMonths.toLocaleString('ru-RU', { maximumFractionDigits: 1 })} мес.`;
      $('.business-offer__rating', card)?.remove();
      if (averageProfit === undefined && values[1]) values[1].closest('.business-offer__stat').hidden = true;
      if (paybackMonths === undefined && values[2]) values[2].closest('.business-offer__stat').hidden = true;
      placeImage($('.business-offer__photo', card), item.main_photo || item.photos?.[0]);
      const more = $('.business-offer__details', card);
      if (more) {
        const destination = listingUrl(item.listing_id);
        more.dataset.authDestination = destination;
        more.dataset.homeAuthenticated = String(Boolean(homeUser));
        more.href = homeUser ? destination : 'login.html';
      }
      const favorite = $('.business-offer__favorite', card);
      if (favorite) {
        favorite.dataset.listingId = item.listing_id;
        updateIconFavorite(favorite, favoriteIds().includes(String(item.listing_id)));
      }
      grid.append(card);
    });
  } catch (error) {
    notify(`Не удалось загрузить предложения: ${error.message}`, 'error');
  }
}

async function resolveHomeUser() {
  try {
    return await resolveCurrentUser();
  } catch { return null; }
}

async function resolveCurrentUser() {
  if (!getAccessToken() && !(await restoreSession())) return null;
  try {
    const user = await me();
    const token = getAccessToken();
    const claims = token?.split('.')[1];
    let tokenRole;
    if (claims) {
      try {
        const normalized = claims.replace(/-/g, '+').replace(/_/g, '/');
        const decoded = decodeURIComponent(atob(normalized).split('').map((character) => `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`).join(''));
        tokenRole = JSON.parse(decoded).role;
      }
      catch { /* The Auth endpoint remains the source of truth for the user role. */ }
    }
    if (user?.role && tokenRole !== undefined && tokenRole !== user.role) {
      await refresh();
    }
    return user;
  } catch (error) {
    if (error.status !== 401) throw error;
    setAccessToken(null);
    if (!(await restoreSession())) return null;
    return me();
  }
}

function applyHomeAccountState(user) {
  const authenticated = Boolean(user);
  $$('[data-home-guest]').forEach((element) => { element.hidden = authenticated; });
  const avatarLink = $('[data-home-avatar]');
  if (avatarLink) {
    avatarLink.hidden = !authenticated;
    if (authenticated) {
      const nameParts = [user.first_name, user.last_name].filter((part) => typeof part === 'string' && part.trim());
      const fallbackName = user.email || 'Профиль';
      const initials = nameParts.length
        ? `${nameParts[0][0]}${nameParts.length > 1 ? nameParts[nameParts.length - 1][0] : ''}`
        : fallbackName.slice(0, 2);
      const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || fallbackName;
      const initialsElement = $('[data-home-avatar-initials]', avatarLink);
      const image = $('[data-home-avatar-image]', avatarLink);
      if (initialsElement) initialsElement.textContent = initials.toLocaleUpperCase('ru-RU');
      avatarLink.setAttribute('aria-label', `Открыть профиль: ${name}`);
      avatarLink.href = user.role === 'moderator' ? 'moderator-profile.html' : 'profile.html';
      if (image) {
        let avatarUrl = null;
        try { if (user.avatar) avatarUrl = new URL(user.avatar, location.href); } catch { /* Use initials for an invalid avatar URL. */ }
        const useAvatar = avatarUrl && avatarUrl.origin === location.origin && ['http:', 'https:'].includes(avatarUrl.protocol)
          && avatarUrl.pathname.startsWith('/public/avatars/');
        image.hidden = !useAvatar;
        if (initialsElement) initialsElement.hidden = Boolean(useAvatar);
        image.onerror = () => {
          image.hidden = true;
          if (initialsElement) initialsElement.hidden = false;
        };
        if (useAvatar) image.src = avatarUrl.href;
        else image.removeAttribute('src');
      }
    }
  }
  $$('[data-auth-destination]').forEach((link) => {
    link.dataset.homeAuthenticated = String(authenticated);
    link.href = authenticated ? link.dataset.authDestination : 'login.html';
  });
  if (!document.documentElement.dataset.homeAuthClickBound) {
    document.documentElement.dataset.homeAuthClickBound = 'true';
    document.addEventListener('click', (event) => {
      const link = event.target.closest('a[data-auth-destination]');
      if (!link || link.dataset.homeAuthenticated === 'true') return;
      event.preventDefault();
      sessionStorage.setItem('mieroventure.redirect', safeInternalDestination(link.dataset.authDestination));
      location.href = 'login.html';
    });
  }
}

const protectedPages = new Set([
  'catalog.html',
  'favorites.html',
  'profile.html',
  'my-listings.html',
  'create-listing.html',
  'listing.html',
  'moderation-queue.html',
  'moderation-detail.html',
  'blacklist.html',
  'moderator-profile.html',
  'moderator-favorites.html',
  'analytics.html',
  'messages.html',
  'moderator-messages.html',
]);

function isListingGuestView() {
  return pageName() === 'listing.html' && !loadedUser;
}

function applyListingGuestView() {
  if (!isListingGuestView()) return;
  const layout = $('.layout');
  layout?.classList.add('listing-guest-layout');
  $('.sidebar', layout)?.remove();
  const main = $('.content', layout);
  if (!main) return;
  main.classList.add('listing--guest');
  let brand = $('.listing-guest-brand', main);
  if (!brand) {
    brand = document.createElement('a');
    brand.className = 'listing-guest-brand';
    brand.href = 'index.html';
    brand.textContent = 'MieroVenture';
    brand.setAttribute('aria-label', 'MieroVenture — главная');
    main.prepend(brand);
  }

  const listingId = listingIdFromHash();
  const registrationUrl = listingId
    ? `registration.html?redirect=${encodeURIComponent(listingUrl(listingId))}`
    : 'registration.html';
  const gate = (element) => {
    if (!element) return;
    element.dataset.registrationGate = registrationUrl;
    if (element.matches('a')) element.href = registrationUrl;
  };
  $$('.summary__fav, .seller__btn, .pager__btn, .listing-guest-action').forEach(gate);
  if (main.dataset.registrationGateBound !== 'true') {
    main.dataset.registrationGateBound = 'true';
    main.addEventListener('click', (event) => {
      const action = event.target.closest('.listing--guest button, .listing--guest a:not([href^="#"]), .seller button, .seller a:not([href^="#"])');
      if (!action || action === brand) return;
      event.preventDefault();
      event.stopPropagation();
      location.href = action.dataset.registrationGate || registrationUrl;
    }, true);
  }
  const favorite = $('.summary__fav');
  if (favorite) favorite.dataset.listingId = listingIdFromHash();
  let action = $('.listing-guest-action');
  if (!action) {
    action = document.createElement('a');
    action.className = 'seller__btn seller__btn--primary listing-guest-action';
    action.textContent = 'Зарегистрироваться, чтобы связаться с продавцом';
    $('.seller')?.append(action);
  }
  gate(action);
}

async function start() {
  const page = pageName();
  // Guest layout (no sidebar, single column) is applied only when there is no session token.
  // A logged-in user keeps the normal layout from the first frame, so the page does not jump.
  // Access control stays on the server: an invalid token still falls back to the guest view.
  if (page === 'listing.html' && !getAccessToken()) document.documentElement.classList.add('listing-guest-pending');
  let activeUser = loadedUser;
  let userResolved = Boolean(activeUser);
  if (protectedPages.has(page)) {
    try {
      activeUser = await resolveCurrentUser();
    } catch {
      // Protected pages fail closed when the session cannot be verified.
    }
    userResolved = true;
    if (!activeUser) {
      if (page === 'listing.html') {
        document.documentElement.classList.remove('listing-guest-pending');
        applyListingGuestView();
      } else if (page !== 'messages.html' && page !== 'moderator-messages.html') {
        location.replace('index.html');
        return;
      }
    } else {
      loadedUser = activeUser;
      const moderatorPages = new Set([
        'moderation-queue.html', 'moderation-detail.html', 'blacklist.html',
        'moderator-profile.html', 'moderator-favorites.html', 'analytics.html',
        'moderator-messages.html',
      ]);
      const sellerPages = new Set(['profile.html', 'my-listings.html', 'create-listing.html', 'favorites.html']);
      if (moderatorPages.has(page) && activeUser.role !== 'moderator') {
        location.replace('profile.html');
        return;
      }
      if (sellerPages.has(page) && activeUser.role === 'moderator') {
        location.replace(page === 'favorites.html' ? 'moderator-favorites.html' : 'moderator-profile.html');
        return;
      }
      if (page === 'listing.html') document.documentElement.classList.remove('listing-guest-pending');
    }
  }

  bindGlobalUi();
  if (!userResolved && page !== 'public-profile.html' && !isListingGuestView()) activeUser = await resolveCurrentUser().catch(() => null);
  if (activeUser) {
    loadedUser = activeUser;
    if (page !== 'messages.html' && page !== 'moderator-messages.html') {
      void provisionTinodeAccount().catch((error) => console.warn('Tinode provisioning will retry on a later visit:', error.message));
      void refreshMessageBadges();
    }
  }
  await applyRoleNavigation();
  if (page !== 'public-profile.html' && !isListingGuestView()) await initializeNotificationCenter(activeUser);
  registerAuthForms();
  bindCatalog();
  bindCreateListing();
  void recordClientNavigation(pageName(), performance.getEntriesByType('navigation')[0]?.duration || 0);

  if (page === 'index.html') bindHome();
  if (page === 'favorites.html' || page === 'moderator-favorites.html') void loadFavorites();
  if (page === 'my-listings.html') loadOwnListings();
  if (page === 'profile.html' || page === 'moderator-profile.html') loadProfile();
  if (page === 'listing.html') loadListingDetail();
  if (page === 'public-profile.html') loadPublicProfile();
  if (page === 'moderation-queue.html') loadModerationQueue();
  if (page === 'moderation-detail.html') bindModerationDetail();
  if (page === 'blacklist.html') bindBlacklist();
  if (page === 'analytics.html') startAnalytics();
}

function metricValue(rows, digits = 1) {
  const total = (rows || []).reduce((sum, row) => sum + Number(row.value?.[1] || 0), 0);
  return Number.isFinite(total) ? total.toFixed(digits) : '—';
}

start();
