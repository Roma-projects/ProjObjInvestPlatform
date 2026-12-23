import { getAccessToken, restoreSession } from '../src/services/api.js';
import {
  getConversation,
  getConversations,
  getTinode,
  getCurrentTinodeUserId,
  isMessageFromCurrentUser,
  getTinodePeerForUser,
  downloadAttachment,
  deactivateConversation,
  getPeerReadSequence,
  isMessageReadByPeer,
  updatePeerReadSequence,
  updatePeerReadSequenceFromSubscription,
  loadEarlierMessages,
  markMessagesRead,
  sendMessage,
} from '../src/services/chat.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/**
 * Пишет имя собеседника и, для модератора, яркий бейдж «МОДЕРАТОР».
 * Строится через DOM (textContent), без innerHTML: имя пользователя не интерпретируется как разметка.
 */
function setTitleWithRole(element, title, isModerator) {
  element.replaceChildren();
  element.append(document.createTextNode(title));
  if (isModerator) {
    const badge = document.createElement('span');
    badge.className = 'chat-role-badge';
    badge.textContent = 'МОДЕРАТОР';
    badge.setAttribute('title', 'Сообщения ведёт модератор платформы');
    element.append(' ', badge);
  }
}

let conversations = [];
let selectedConversation = null;
let selectedTopic = null;
let activeFilter = 'all';
let conversationRequestId = 0;
let hasEarlierMessages = false;
let loadingEarlierMessages = false;
let stopFollowingLatest = null;
let isFollowingLatest = false;
const chatDiagnosticsEnabled = new URLSearchParams(location.search).has('chat-debug')
  || localStorage.getItem('mieroChatDiagnostics') === '1';
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const ALLOWED_ATTACHMENT_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf', 'text/plain']);
const ALLOWED_ATTACHMENT_EXTENSIONS = /\.(?:jpe?g|png|gif|webp|pdf|txt)$/i;

function isAllowedAttachment(file) {
  const type = file.type.toLowerCase();
  return ALLOWED_ATTACHMENT_EXTENSIONS.test(file.name)
    && (!type || ALLOWED_ATTACHMENT_TYPES.has(type));
}

function messageText(content) {
  if (typeof content === 'string') return content;
  const value = content?.txt;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((part) => typeof part === 'string' ? part : part?.text || '').join('');
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.txt === 'string') return value.txt;
    if (Array.isArray(value.blocks)) return value.blocks.map((block) => block?.text || '').join('\n');
  }
  return '';
}

function traceTinodeEvent(event, details) {
  if (!chatDiagnosticsEnabled) return;
  const entry = { event, ...details, capturedAt: new Date().toISOString() };
  const events = window.__mieroChatDiagnostics || [];
  events.push(entry);
  if (events.length > 200) events.splice(0, events.length - 200);
  window.__mieroChatDiagnostics = events;
  console.info(`[MieroV][Tinode ${event}]`, entry);
}

function profileUrl(conversation) {
  // `id` may identify a Tinode topic or a conversation; only the explicit
  // application participant UUID is safe to use for a public profile URL.
  const userId = conversation?.participant_id;
  return /^[0-9a-f-]{36}$/i.test(String(userId || ''))
    ? `public-profile.html?id=${encodeURIComponent(userId)}`
    : null;
}

/**
 * Возвращает безопасный URL аватара собеседника, если значение — путь вида
 * /public/avatars/* на том же домене. Иначе null (оставляем инициал).
 */
function conversationAvatarUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value, location.href);
    if (url.origin === location.origin && url.pathname.startsWith('/public/avatars/')) {
      return url.href.replaceAll('"', '%22');
    }
  } catch {
    /* Некорректный URL аватара — оставляем инициал. */
  }
  return null;
}

function formatFileSize(size) {
  return size < 1024 * 1024 ? `${Math.max(1, Math.round(size / 1024))} КБ` : `${(size / (1024 * 1024)).toFixed(1)} МБ`;
}

function show(text, type = 'info') {
  let toast = $('.miero-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.className = 'miero-toast';
    toast.setAttribute('role', 'status');
    document.body.append(toast);
  }
  toast.textContent = text;
  toast.classList.toggle('miero-toast--error', type === 'error');
  clearTimeout(show.timer);
  show.timer = setTimeout(() => toast.remove(), 4500);
}

function empty(container, message) {
  if (!container) return;
  const note = document.createElement('p');
  note.className = 'chat-empty';
  note.textContent = message;
  container.replaceChildren(note);
}

function renderConversations() {
  const list = $('#conversation-list');
  if (!list) return;
  list.replaceChildren();
  const unreadTotal = conversations.reduce((sum, item) => {
    const count = Number(item.unread_count);
    return sum + (Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0);
  }, 0);
  $('#chat-count-all').textContent = String(conversations.length);
  $('#chat-count-unread').textContent = String(unreadTotal);
  const visible = conversations.filter((item) => activeFilter === 'all' || Number(item.unread_count || 0) > 0);
  if (!visible.length) {
    empty(list, activeFilter === 'unread' ? 'Непрочитанных диалогов нет.' : 'Диалогов пока нет. Откройте объявление и нажмите «Написать».');
    return;
  }
  visible.forEach((conversation) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `conversation-link${selectedConversation?.id === conversation.id ? ' is-active' : ''}`;
    button.dataset.participantId = String(conversation.participant_id || conversation.id || '');
    button.setAttribute('aria-label', `Открыть чат: ${conversation.title || 'Пользователь'}`);
    const avatar = document.createElement('span');
    avatar.className = 'conversation-avatar';
    avatar.textContent = (conversation.title || 'П').slice(0, 1).toLocaleUpperCase('ru-RU');
    const avatarUrl = conversationAvatarUrl(conversation.avatar);
    if (avatarUrl) {
      avatar.style.backgroundImage = `url("${avatarUrl}")`;
      avatar.classList.add('conversation-avatar--image');
    }
    const detail = document.createElement('span');
    detail.className = 'conversation-details';
    const titleRow = document.createElement('span');
    titleRow.className = 'conversation-row';
    const name = document.createElement('span');
    name.className = 'conversation-title';
    setTitleWithRole(name, conversation.title || 'Пользователь', conversation.is_moderator);
    titleRow.append(name);
    if (conversation.last_message_at) {
      const time = document.createElement('time');
      time.className = 'conversation-time';
      const timestamp = new Date(conversation.last_message_at);
      if (!Number.isNaN(timestamp.getTime())) time.dateTime = timestamp.toISOString();
      time.textContent = formatConversationTime(conversation.last_message_at);
      titleRow.append(time);
    }
    const previewRow = document.createElement('span');
    previewRow.className = 'conversation-row';
    const preview = document.createElement('span');
    preview.className = 'conversation-preview';
    preview.textContent = messageText(conversation.last_message?.content ? conversation.last_message.content : { txt: conversation.last_message?.text }) || 'Новый диалог';
    previewRow.append(preview);
    detail.append(titleRow, previewRow);
    button.append(avatar, detail);
    if (Number(conversation.unread_count) > 0) {
      const badge = document.createElement('span');
      badge.className = 'conversation-unread';
      badge.textContent = String(Math.trunc(Number(conversation.unread_count)));
      previewRow.append(badge);
    }
    button.addEventListener('click', () => void openConversation(conversation));
    list.append(button);
  });
}

function formatMessageTime(value) {
  const date = value instanceof Date ? value : new Date(value || Date.now());
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function formatConversationTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

function isAtBottom(feed, threshold = 100) {
  return feed.scrollHeight - feed.scrollTop - feed.clientHeight <= threshold;
}

function followLatestWhileContentLoads(feed) {
  let active = true;
  let positionedAtLatest = false;
  isFollowingLatest = true;
  const scrollToEnd = () => {
    if (!active) return;
    feed.scrollTop = feed.scrollHeight;
    positionedAtLatest = true;
  };
  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(scrollToEnd)
    : null;
  resizeObserver?.observe(feed);
  const handleScroll = () => {
    if (positionedAtLatest && feed.scrollHeight - feed.scrollTop - feed.clientHeight > 120) {
      stop();
    } else {
      isFollowingLatest = true;
    }
  };
  const stop = () => {
    if (!active) return;
    active = false;
    isFollowingLatest = false;
    resizeObserver?.disconnect();
    feed.removeEventListener('scroll', handleScroll);
  };
  feed.addEventListener('scroll', handleScroll, { passive: true });
  requestAnimationFrame(scrollToEnd);
  return stop;
}

function insertMessageBySequence(feed, element, sequence) {
  if (!Number.isFinite(sequence) || sequence <= 0) {
    feed.append(element);
    return;
  }
  const nextMessage = $$('.message-bubble', feed).find((item) => {
    if (item === element) return false;
    const itemSequence = Number(item.dataset.seq);
    return Number.isFinite(itemSequence) && itemSequence > sequence;
  });
  if (nextMessage) feed.insertBefore(element, nextMessage);
  else feed.append(element);
}

function ensureOwnReadReceipt(element, topic, sequence) {
  element.classList.add('message-bubble--own');
  let check = $('.message-check-icon', element);
  if (!check) {
    const meta = $('.message-meta', element);
    if (!meta) return;
    check = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    check.setAttribute('viewBox', '0 0 18 12');
    check.setAttribute('aria-hidden', 'true');
    check.classList.add('message-check-icon');
    const firstTick = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    firstTick.setAttribute('d', 'M1 6 3.5 8.5 7.5 4');
    check.append(firstTick);
    meta.append(check);
  }
  const read = isMessageReadByPeer(topic, sequence);
  check.classList.toggle('message-read', read);
  check.setAttribute('aria-label', read ? 'Прочитано' : 'Отправлено');
  const secondTick = check.querySelector('[data-second-tick]');
  if (read && !secondTick) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.dataset.secondTick = 'true';
    path.setAttribute('d', 'M11 6 13.5 8.5 17.5 4');
    check.append(path);
  } else if (!read) {
    secondTick?.remove();
  }
}

function confirmPendingMessage(feed, pending, sequence, timestamp, topic) {
  if (!pending || !Number.isSafeInteger(sequence) || sequence <= 0) return false;
  const duplicate = $$('.message-bubble', feed).find((item) => (
    item !== pending && Number(item.dataset.seq) === sequence
  ));
  if (duplicate) {
    // Tinode's publish ACK routes the server echo through onData before the
    // send promise resolves. Keep that authoritative echo, not a second bubble.
    duplicate.classList.remove('message-bubble--pending', 'message-bubble--failed');
    duplicate._tinodeMessage = {
      ...(duplicate._tinodeMessage || pending._tinodeMessage),
      seq: sequence,
      ts: timestamp,
    };
    const pendingPreview = $('.message-bubble__attachment--local', pending);
    const duplicateImage = $('.message-bubble__attachment', duplicate);
    if (pendingPreview && duplicateImage) {
      URL.revokeObjectURL(pending._localPreviewUrl || pendingPreview.src);
    } else if (pendingPreview && !duplicateImage) {
      pendingPreview.classList.remove('message-bubble__attachment--local');
      duplicate.insertBefore(pendingPreview, $('.message-meta', duplicate));
      duplicate._localPreviewUrl = pending._localPreviewUrl;
    }
    ensureOwnReadReceipt(duplicate, topic, sequence);
    pending.remove();
    insertMessageBySequence(feed, duplicate, sequence);
    return true;
  }

  pending.dataset.seq = String(sequence);
  pending._tinodeMessage = { ...pending._tinodeMessage, seq: sequence, ts: timestamp };
  pending.classList.remove('message-bubble--pending', 'message-bubble--failed');
  const time = $('time', pending);
  if (time) {
    time.dateTime = timestamp instanceof Date ? timestamp.toISOString() : String(timestamp || '');
    time.textContent = formatMessageTime(timestamp);
  }
  ensureOwnReadReceipt(pending, topic, sequence);
  insertMessageBySequence(feed, pending, sequence);
  return true;
}

function matchOwnPendingMessage(feed, message) {
  if (!isMessageFromCurrentUser(message)) return null;
  const pendingMessages = $$('.message-bubble--pending', feed)
    .filter((element) => element._tinodeMessage?.from === getCurrentTinodeUserId());
  return pendingMessages.find((element) => (
    messageText(element._tinodeMessage.content) === messageText(message.content)
  )) || (pendingMessages.length === 1 ? pendingMessages[0] : null);
}

function matchUnattributedPendingMessage(feed, message) {
  if (message?.from || !Number.isSafeInteger(Number(message?.seq)) || Number(message.seq) <= 0) return null;
  const ownUid = getCurrentTinodeUserId();
  if (!ownUid) return null;
  const text = messageText(message.content);
  const matches = $$('.message-bubble--pending', feed).filter((element) => (
    element._tinodeMessage?.from === ownUid
    && messageText(element._tinodeMessage.content) === text
  ));
  // A noecho publish ACK has no sender UID. Reconcile only when its server
  // sequence and content identify exactly one pending message in this topic.
  return matches.length === 1 ? matches[0] : null;
}

function visibleMessageText(content) {
  const text = messageText(content);
  const fileNames = (content?.ent || [])
    .filter((entity) => entity?.tp === 'EX')
    .map((entity) => entity.data?.name)
    .filter(Boolean);
  // Имя файла уже выведено ссылкой вложения, поэтому не повторяем его подписью.
  return fileNames.includes(text.trim()) ? '' : text;
}

function attachmentDownloadLink(entity, ref, label) {
  const link = document.createElement('a');
  link.className = 'message-bubble__file';
  link.href = '#';
  link.download = entity.data?.name || 'attachment';
  link.textContent = label;
  link.addEventListener('click', async (event) => {
    if (link.dataset.ready === 'true') return;
    event.preventDefault();
    try {
      link.href = await downloadAttachment(ref);
      link.dataset.ready = 'true';
      link.click();
    } catch (error) {
      show(error.message, 'error');
    }
  });
  return link;
}

function renderMessage(message) {
  if (!message || !selectedTopic) return;
  const feed = $('#message-feed');
  if (!feed) return;
  const sequence = String(message.seq || '');
  const isPending = message.seq < 0 || Number(message.seq) >= 0x7fffffff;
  if (isPending && $$('.message-bubble--pending', feed).some((item) => (
    item._tinodeMessage === message
    || (item._tinodeMessage?.from === getCurrentTinodeUserId()
      && item.querySelector('p')?.textContent === messageText(message.content))
  ))) return;
  const pendingElement = !isPending
    ? $$('.message-bubble--pending', feed).find((item) => item._tinodeMessage === message)
      || matchOwnPendingMessage(feed, message)
      || matchUnattributedPendingMessage(feed, message)
    : null;
  if (pendingElement) {
    traceTinodeEvent('publish-echo-reconciled', {
      topic: selectedTopic?.name || null,
      ownUid: getCurrentTinodeUserId() || null,
      from: message.from || null,
      seq: Number(message.seq) || null,
      unattributed: !message.from,
    });
    pendingElement.dataset.seq = sequence;
    confirmPendingMessage(feed, pendingElement, Number(message.seq), message.ts, selectedTopic);
    refreshOwnReadReceipts(selectedTopic);
    return;
  }
  if (!isPending && Number.isFinite(Number(message.seq)) && Number(message.seq) > 0) {
    const pendingMatch = matchOwnPendingMessage(feed, message);
    if (pendingMatch) {
      const preview = $('.message-bubble__attachment--local', pendingMatch);
      const paragraph = $('p', pendingMatch);
      if (paragraph) paragraph.textContent = visibleMessageText(message.content);
      if (preview) {
        preview.alt = message.content?.ent?.find((entity) => entity?.tp === 'EX')?.data?.name
          || 'Вложенное изображение';
      }
      $$('.message-bubble__attachment:not(.message-bubble__attachment--local), .message-bubble__file', pendingMatch)
        .forEach((node) => node.remove());
      let previewUsed = false;
      for (const entity of message.content?.ent || []) {
        if (entity?.tp !== 'EX' || !entity.data?.ref) continue;
        const ref = entity.data.ref;
        if (String(entity.data.mime || '').startsWith('image/')) {
          const image = preview && !previewUsed ? preview : document.createElement('img');
          previewUsed = true;
          image.className = 'message-bubble__attachment';
          image.alt = entity.data.name || 'Вложенное изображение';
          image.decoding = 'async';
          if (!image.isConnected) pendingMatch.insertBefore(image, $('.message-meta', pendingMatch));
          image.addEventListener('load', () => {
            if (previewUsed && pendingMatch._localPreviewUrl && image.src !== pendingMatch._localPreviewUrl) {
              URL.revokeObjectURL(pendingMatch._localPreviewUrl);
              delete pendingMatch._localPreviewUrl;
            }
            if (isFollowingLatest) feed.scrollTop = feed.scrollHeight;
          }, { once: true });
          void downloadAttachment(ref).then((url) => { image.src = url; }).catch(() => {
            image.alt = 'Не удалось загрузить вложенное изображение';
          });
          continue;
        }
        pendingMatch.insertBefore(
          attachmentDownloadLink(entity, ref, entity.data.name || 'Открыть файл'),
          $('.message-meta', pendingMatch),
        );
      }
      if (preview && !previewUsed) {
        URL.revokeObjectURL(pendingMatch._localPreviewUrl || preview.src);
        delete pendingMatch._localPreviewUrl;
        preview.remove();
      }
      if (previewUsed) {
        preview?.classList.remove('message-bubble__attachment--local');
      }
      confirmPendingMessage(feed, pendingMatch, Number(message.seq), message.ts, selectedTopic);
      refreshOwnReadReceipts(selectedTopic);
      return;
    }
  }
  // Tinode's no-echo publication confirmation can contain a sequence and
  // timestamp but no sender. Reconcile it to the optimistic, authenticated
  // draft above; never render an un-attributed server/cache row as the peer.
  if (!message.from && !isPending) return;
  if (sequence && !isPending && $$('.message-bubble', feed).some((item) => item.dataset.seq === sequence)) {
    // Tinode can report a cached message and the same sequence again while
    // completing metadata synchronization; each server sequence is one bubble.
    const duplicate = $$('.message-bubble', feed).find((item) => item.dataset.seq === sequence);
    if (isMessageFromCurrentUser(message) && !duplicate.classList.contains('message-bubble--own')) {
      duplicate.classList.add('message-bubble--own');
      duplicate._tinodeMessage = message;
      ensureOwnReadReceipt(duplicate, selectedTopic, Number(message.seq));
      duplicate.classList.remove('message-bubble--pending', 'message-bubble--failed');
    }
    refreshOwnReadReceipts(selectedTopic);
    return;
  }
  const placeholder = $('.chat-empty', feed);
  placeholder?.remove();
  const element = document.createElement('article');
  // Optimistic messages are authored by the current session even if Tinode's
  // UID has not populated yet; don't make the immediate sent check depend on
  // resolving that UID a second time in the renderer.
  const isOwn = Boolean(message._optimisticOwn || isMessageFromCurrentUser(message));
  element.className = `message-bubble${isOwn ? ' message-bubble--own' : ''}`;
  if (isPending) {
    element.classList.add('message-bubble--pending');
    element._tinodeMessage = message;
  }
  element.dataset.seq = sequence;
  if (message._failed) element.classList.add('message-bubble--failed');
  const paragraph = document.createElement('p');
  paragraph.textContent = visibleMessageText(message.content);
  if (paragraph.textContent) element.append(paragraph);
  if (isPending && message._attachmentPreviewUrl) {
    const image = document.createElement('img');
    image.className = 'message-bubble__attachment message-bubble__attachment--local';
    image.alt = 'Предварительный просмотр вложения';
    image.decoding = 'async';
    image.src = message._attachmentPreviewUrl;
    element._localPreviewUrl = message._attachmentPreviewUrl;
    image.addEventListener('load', () => {
      if (isFollowingLatest) feed.scrollTop = feed.scrollHeight;
    }, { once: true });
    element.append(image);
  }
  for (const entity of message.content?.ent || []) {
    if (entity?.tp !== 'EX' || !entity.data?.ref) continue;
    const ref = entity.data.ref;
    if (String(entity.data.mime || '').startsWith('image/')) {
      const image = document.createElement('img');
      image.className = 'message-bubble__attachment';
      image.alt = entity.data.name || 'Вложенное изображение';
      image.decoding = 'async';
      image.addEventListener('load', () => {
        if (isFollowingLatest) feed.scrollTop = feed.scrollHeight;
      }, { once: true });
      void downloadAttachment(ref).then((url) => { image.src = url; }).catch(() => {
        image.alt = 'Не удалось загрузить вложенное изображение';
      });
      element.append(image);
      element.append(attachmentDownloadLink(entity, ref, 'Скачать фото'));
    } else {
      element.append(attachmentDownloadLink(entity, ref, entity.data.name || 'Открыть файл'));
    }
  }
  const meta = document.createElement('span');
  meta.className = 'message-meta';
  const time = document.createElement('time');
  time.dateTime = message.ts instanceof Date ? message.ts.toISOString() : String(message.ts || '');
  time.textContent = formatMessageTime(message.ts);
  meta.append(time);
  if (isOwn) {
    const check = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    check.setAttribute('viewBox', '0 0 18 12');
    check.setAttribute('aria-hidden', 'true');
    check.classList.add('message-check-icon');
    const read = isMessageReadByPeer(selectedTopic, message.seq);
    check.classList.toggle('message-read', read);
    const firstTick = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    firstTick.setAttribute('d', 'M1 6 3.5 8.5 7.5 4');
    check.append(firstTick);
    if (read) {
      const secondTick = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      secondTick.dataset.secondTick = 'true';
      secondTick.setAttribute('d', 'M11 6 13.5 8.5 17.5 4');
      check.append(secondTick);
    } else if (isPending) {
      check.dataset.singleTick = 'true';
      firstTick.dataset.singleTick = 'true';
      firstTick.setAttribute('d', 'M3 6 6 9 12 3');
    }
    check.setAttribute('aria-label', read ? 'Прочитано' : 'Отправлено');
    meta.append(check);
  }
  element.append(meta);
  insertMessageBySequence(feed, element, Number(message.seq));
  if (isOwn && selectedTopic) refreshOwnReadReceipts(selectedTopic);
}

function scrollToLatest(feed) {
  requestAnimationFrame(() => {
    feed.scrollTop = feed.scrollHeight;
    requestAnimationFrame(() => { feed.scrollTop = feed.scrollHeight; });
  });
}

async function loadEarlierHistory(feed, topic) {
  if (loadingEarlierMessages || !hasEarlierMessages || !topic || feed.scrollTop > 40) return;
  const firstMessage = $('.message-bubble', feed);
  const beforeSeq = Number(firstMessage?.dataset.seq || 0);
  if (!beforeSeq) return;
  loadingEarlierMessages = true;
  const oldHeight = feed.scrollHeight;
  const oldTop = feed.scrollTop;
  try {
    const result = await loadEarlierMessages(topic, beforeSeq);
    hasEarlierMessages = result.hasEarlier;
    const previousTopic = selectedTopic;
    selectedTopic = topic;
    const previousHeight = feed.scrollHeight;
    result.messages.forEach(renderMessage);
    selectedTopic = previousTopic;
    if (feed.scrollHeight > previousHeight) feed.scrollTop = oldTop + feed.scrollHeight - oldHeight;
  } catch (error) {
    show(`Не удалось загрузить предыдущие сообщения: ${error.message}`, 'error');
  } finally {
    loadingEarlierMessages = false;
  }
}

function refreshOwnReadReceipts(topic) {
  if (!topic || topic !== selectedTopic) return;
  const readSeq = getPeerReadSequence(topic);
  $$('.message-bubble--own', $('#message-feed')).forEach((message) => {
    const sequence = Number(message.dataset.seq);
    const read = sequence > 0 && (
      readSeq >= sequence || isMessageReadByPeer(topic, sequence)
    );
    const check = $('.message-check-icon', message);
    if (!check) return;
    check.classList.toggle('message-read', read);
    check.setAttribute('aria-label', read ? 'Прочитано' : 'Отправлено');
    let firstTick = check.querySelector('path:not([data-second-tick])');
    if (!firstTick) {
      firstTick = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      check.prepend(firstTick);
    }
    firstTick.removeAttribute('data-single-tick');
    firstTick.setAttribute('d', 'M1 6 3.5 8.5 7.5 4');
    const secondTick = check.querySelector('[data-second-tick]');
    if (read && !secondTick) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.dataset.secondTick = 'true';
      path.setAttribute('d', 'M11 6 13.5 8.5 17.5 4');
      check.append(path);
    } else if (!read) secondTick?.remove();
  });
}

async function openConversation(conversation) {
  selectedConversation = conversation;
  const requestId = ++conversationRequestId;
  stopFollowingLatest?.();
  stopFollowingLatest = null;
  let openingTopic = null;
  let conversationReady = false;
  renderConversations();
  // Подводим активный диалог к видимой области списка, чтобы после перехода по
  // уведомлению «ползунок» списка диалогов не оставался в стороне от выбранного чата.
  $('#conversation-list .conversation-link.is-active')?.scrollIntoView({ block: 'nearest' });
  const feed = $('#message-feed');
  const heading = $('#conversation-heading');
  const name = $('.conversation-heading__name', heading);
  const avatar = $('#conversation-avatar');
  const profileLink = $('#conversation-profile-link');
  const profileDetailsLink = $('#conversation-profile-details');
  [profileLink, profileDetailsLink].forEach((link) => {
    if (!link || link.dataset.profileNavigationBound === 'true') return;
    link.dataset.profileNavigationBound = 'true';
    link.addEventListener('click', (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const href = link.getAttribute('href');
      if (!href || href === '#') return;
      event.preventDefault();
      location.assign(href);
    });
  });
  deactivateConversation(selectedTopic);
  selectedTopic = null;
  if (name) setTitleWithRole(name, conversation.title || 'Пользователь', conversation.is_moderator);
  if (avatar) avatar.textContent = (conversation.title || 'П').slice(0, 1).toLocaleUpperCase('ru-RU');
  const href = profileUrl(conversation);
  if (profileLink) {
    if (href) profileLink.href = href;
    profileLink.hidden = !href;
  }
  if (profileDetailsLink) {
    if (href) profileDetailsLink.href = href;
    profileDetailsLink.hidden = !href;
  }
  if (heading) heading.hidden = false;
  empty(feed, 'Загружаем переписку…');
  try {
    const result = await getConversation(conversation.tinode_uid || conversation.tinode_topic || conversation.participant_id, {
      onData: (message, topic) => {
        openingTopic = topic;
        if (message) {
          traceTinodeEvent('data', {
            topic: topic?.name || null,
            ownUid: getCurrentTinodeUserId() || null,
            from: message.from || null,
            seq: Number(message.seq) || null,
            own: isMessageFromCurrentUser(message),
            hasAttachment: Boolean(message.content?.ent?.some((entity) => entity?.tp === 'EX')),
          });
        }
        if (requestId !== conversationRequestId || !conversationReady) return;
        if (!message) {
          const messages = [];
          selectedTopic?.messages((item) => messages.push(item));
          const emptyFeed = $('.chat-empty', feed);
          if (messages.length) emptyFeed?.remove();
          messages
            .sort((first, second) => Number(first.seq) - Number(second.seq))
            .forEach(renderMessage);
          refreshOwnReadReceipts(selectedTopic);
          scrollToLatest(feed);
        } else {
          const wasAtBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
          renderMessage(message);
          if (wasAtBottom) scrollToLatest(feed);
          if (wasAtBottom && !isMessageFromCurrentUser(message) && document.visibilityState === 'visible') {
            void markMessagesRead(topic);
          }
        }
      },
      onMetaDesc: (_message, topic) => {
        renderConversations();
        refreshOwnReadReceipts(topic);
      },
      onInfo: (info, topic) => {
        const accepted = info.what === 'read' ? updatePeerReadSequence(topic, info) : false;
        if (info.what === 'read' || info.what === 'recv') {
          const subscriptions = [];
          topic?.subscribers?.((subscription, uid) => {
            subscriptions.push({
              uid: uid ?? null,
              user: subscription?.user ?? null,
              read: Number(subscription?.read) || 0,
              recv: Number(subscription?.recv) || 0,
            });
          });
          traceTinodeEvent('info', {
            topic: topic?.name || null,
            ownUid: getCurrentTinodeUserId() || null,
            peerUid: topic?.p2pPeerDesc?.()?.user || null,
            what: info.what,
            from: info.from || null,
            seq: Number(info.seq) || null,
            localEcho: Boolean(info._noForwarding),
            readAccepted: accepted,
            peerReadSeq: getPeerReadSequence(topic),
            subscriptions,
          });
        }
        if (info.what === 'read' || info.what === 'recv') refreshOwnReadReceipts(topic);
      },
      onMetaSub: (subscription, topic) => {
        const accepted = updatePeerReadSequenceFromSubscription(topic, subscription);
        if (accepted) {
          traceTinodeEvent('subscription-read', {
            topic: topic?.name || null,
            ownUid: getCurrentTinodeUserId() || null,
            peerUid: subscription.user,
            seq: Number(subscription.read),
            peerReadSeq: getPeerReadSequence(topic),
          });
        }
        refreshOwnReadReceipts(topic);
      },
    });
    if (requestId !== conversationRequestId) {
      deactivateConversation(result.topic);
      return;
    }
    selectedTopic = result.topic;
    conversationReady = true;
    hasEarlierMessages = result.messages.length >= 30 && result.messages[0]?.seq > 1;
    const conversationTitle = result.title || conversation.title || result.peer?.public?.fn || 'Пользователь';
    if (name) setTitleWithRole(name, conversationTitle, conversation.is_moderator);
    if (avatar) avatar.textContent = conversationTitle.slice(0, 1).toLocaleUpperCase('ru-RU');
    // Актуальный аватар берём из identity (auth-service) — Tinode's public.photo мог устареть,
    // если фото загрузили уже после создания Tinode-аккаунта.
    const peerPhoto = conversationAvatarUrl(conversation.avatar)
      || conversationAvatarUrl(result.peer?.public?.photo);
    if (avatar && peerPhoto) {
      avatar.style.backgroundImage = `url("${peerPhoto}")`;
      avatar.classList.add('conversation-avatar--image');
    } else if (avatar) {
      avatar.style.backgroundImage = '';
      avatar.classList.remove('conversation-avatar--image');
    }
    feed.replaceChildren();
    result.messages.forEach(renderMessage);
    if (!result.messages.length) empty(feed, 'Напишите первое сообщение.');
    stopFollowingLatest = followLatestWhileContentLoads(feed);
    scrollToLatest(feed);
    feed.onscroll = () => {
      void loadEarlierHistory(feed, result.topic);
      const atBottom = isAtBottom(feed, 80);
      if (atBottom && document.visibilityState === 'visible') {
        void markMessagesRead(result.topic);
        conversation.unread_count = 0;
        renderConversations();
      }
    };
    if (document.visibilityState === 'visible') {
      await markMessagesRead(result.topic);
      conversation.unread_count = 0;
      renderConversations();
    }
  } catch (error) {
    if (requestId !== conversationRequestId) {
      if (openingTopic) deactivateConversation(openingTopic);
      return;
    }
    empty(feed, `Не удалось загрузить переписку: ${error.message}`);
  }
}

async function refreshConversations({ openSelected = true } = {}) {
  try {
    conversations = (await getConversations()).items || [];
  } catch (error) {
    show(error.message || 'Не удалось загрузить список диалогов', 'error');
    return;
  }
  renderConversations();
  const requestedUid = decodeURIComponent(location.hash.slice(1));
  const requestedConversation = conversations.find((item) =>
    item.id === requestedUid || item.participant_id === requestedUid || item.tinode_uid === requestedUid,
  );
  if (requestedConversation && selectedConversation?.id === requestedConversation.id) {
    selectedConversation = requestedConversation;
  } else if (/^[0-9a-f-]{36}$/i.test(requestedUid) && selectedConversation?.id !== requestedUid && openSelected) {
    if (requestedConversation) {
      await openConversation(requestedConversation);
      return;
    }
    const peer = await getTinodePeerForUser(requestedUid);
    const selected = { id: requestedUid, participant_id: requestedUid, tinode_uid: peer.uid, title: peer.title, avatar: peer.avatar, is_moderator: peer.is_moderator };
    selectedConversation = selected;
    await openConversation(selected);
  } else if (requestedUid.startsWith('usr') && selectedConversation?.id !== requestedUid && openSelected) {
    if (requestedConversation) {
      await openConversation(requestedConversation);
      return;
    }
    const selected = { id: requestedUid, participant_id: requestedUid, tinode_uid: requestedUid, title: 'Пользователь' };
    selectedConversation = selected;
    await openConversation(selected);
  } else if (requestedConversation && selectedConversation?.id !== requestedConversation.id && openSelected) {
    await openConversation(requestedConversation);
  } else if (!selectedConversation && conversations.length && openSelected) {
    await openConversation(conversations[0]);
  }
}

async function start() {
  if (!getAccessToken() && !(await restoreSession())) {
    sessionStorage.setItem('mieroventure.redirect', 'messages.html');
    location.replace('login.html');
    return;
  }
  try {
    await getTinode();
    await refreshConversations();
    window.addEventListener('tinode:contacts-updated', () => void refreshConversations({ openSelected: false }));
    window.addEventListener('tinode:connection', (event) => {
      if (event.detail?.connected) void refreshConversations({ openSelected: false });
      else if (selectedTopic) show('Соединение с чатом потеряно. Переподключаемся…', 'error');
    });
    document.addEventListener('visibilitychange', () => {
      const feed = $('#message-feed');
      const atBottom = feed && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
      if (document.visibilityState === 'visible' && atBottom && selectedTopic) {
        void markMessagesRead(selectedTopic);
        if (selectedConversation) {
          selectedConversation.unread_count = 0;
          renderConversations();
        }
      }
    });
    window.addEventListener('hashchange', () => void refreshConversations());
    if (!selectedConversation && conversations.length === 0 && decodeURIComponent(location.hash.slice(1)).startsWith('usr')) {
      const peerUid = decodeURIComponent(location.hash.slice(1));
      selectedConversation = { id: peerUid, participant_id: peerUid, tinode_uid: peerUid, title: 'Пользователь' };
      await openConversation(selectedConversation);
    }
  } catch (error) {
    show(error.message || 'Не удалось подключить чат', 'error');
    empty($('#conversation-list'), 'Чат временно недоступен. Повторите попытку позже.');
  }

  $$('.conversation-filters [data-chat-filter]').forEach((button) => button.addEventListener('click', () => {
    activeFilter = button.dataset.chatFilter;
    $$('.conversation-filters [data-chat-filter]').forEach((item) => item.classList.toggle('is-active', item === button));
    renderConversations();
  }));

  const fileInput = $('#message-attachment');
  const attachButton = $('#message-attach');
  const attachmentPreview = $('#message-attachment-preview');
  const attachmentName = $('.message-attachment-preview__name');
  const attachmentSize = $('.message-attachment-preview__size');
  const clearAttachment = () => {
    const previousPreview = fileInput?._previewUrl;
    if (previousPreview) URL.revokeObjectURL(previousPreview);
    if (fileInput) delete fileInput._previewUrl;
    const previewImage = $('#message-attachment-preview img');
    if (previewImage) previewImage.removeAttribute('src');
    attachmentPreview?.classList.remove('is-loaded');
    if (fileInput) fileInput.value = '';
    if (attachmentPreview) attachmentPreview.hidden = true;
    if (attachmentName) attachmentName.textContent = '';
    if (attachmentSize) attachmentSize.textContent = '';
    attachButton?.setAttribute('aria-label', 'Прикрепить фото или лёгкий файл');
    if (attachButton) attachButton.removeAttribute('title');
  };
  attachButton?.addEventListener('click', () => fileInput?.click());
  $('#message-attachment-remove')?.addEventListener('click', clearAttachment);
  fileInput?.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    if (!file) {
      clearAttachment();
      return;
    }
    const mime = file.type.toLowerCase();
    const typeAllowed = ALLOWED_ATTACHMENT_EXTENSIONS.test(file.name)
      && (!mime || ALLOWED_ATTACHMENT_TYPES.has(mime));
    if (!typeAllowed) {
      clearAttachment();
      show('Можно прикрепить только изображение (JPG, PNG, GIF, WebP), PDF или TXT.', 'error');
      return;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      clearAttachment();
      show('Размер вложения не должен превышать 8 МБ.', 'error');
      return;
    }
    if (attachmentName) attachmentName.textContent = file.name;
    if (attachmentSize) attachmentSize.textContent = formatFileSize(file.size);
    if (attachmentPreview) attachmentPreview.hidden = false;
    if (fileInput && (file.type.startsWith('image/') || /\.(?:jpe?g|png|gif|webp)$/i.test(file.name))) {
      if (fileInput._previewUrl) URL.revokeObjectURL(fileInput._previewUrl);
      fileInput._previewUrl = URL.createObjectURL(file);
      const previewImage = $('img', attachmentPreview);
      if (previewImage) previewImage.src = fileInput._previewUrl;
      previewImage?.addEventListener('load', () => {
        attachmentPreview.classList.add('is-loaded');
      }, { once: true });
    } else if (fileInput) {
      delete fileInput._previewUrl;
    }
    if (attachButton) {
      attachButton.setAttribute('aria-label', `Изменить вложение: ${file.name}`);
      attachButton.title = file.name;
    }
  });

  $('#message-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!selectedTopic) return show('Сначала выберите диалог.', 'error');
    const input = $('#message-text');
    const text = input.value.trim();
    const file = fileInput?.files?.[0] || null;
    if (!text && !file) return;
    if (file && (file.size > MAX_ATTACHMENT_BYTES || !isAllowedAttachment(file))) {
      show(file.size > MAX_ATTACHMENT_BYTES ? 'Размер вложения не должен превышать 8 МБ.' : 'Этот тип файла нельзя прикрепить.', 'error');
      return;
    }
    const submit = $('button[type="submit"]', event.currentTarget);
    submit.disabled = true;
    const attachmentPreviewUrl = fileInput?._previewUrl || null;
    const localPreviewUrl = attachmentPreviewUrl || (file && (
      file.type.startsWith('image/') || /\.(?:jpe?g|png|gif|webp)$/i.test(file.name)
    ) ? URL.createObjectURL(file) : null);
    const pendingMessage = {
      seq: 0x7fffffff + (Date.now() % 1000000),
      from: getCurrentTinodeUserId(),
      _optimisticOwn: true,
      ts: new Date(),
      content: text || file?.name || '',
      _attachmentPreviewUrl: localPreviewUrl,
    };
    const publishTopic = selectedTopic;
    const publishConversationId = selectedConversation?.id || null;
    const publishRecipientId = selectedConversation?.participant_id || null;
    const feed = $('#message-feed');
    if (fileInput && fileInput._previewUrl === localPreviewUrl) delete fileInput._previewUrl;
    renderMessage(pendingMessage);
    traceTinodeEvent('publish-pending', {
      topic: publishTopic?.name || null,
      conversationId: publishConversationId,
      ownUid: pendingMessage.from || null,
      hasCheck: Boolean($('.message-check-icon', feed)),
      hasAttachment: Boolean(file),
    });
    try {
      const response = await sendMessage(publishTopic, text, file, publishRecipientId);
      const confirmedSequence = Number(response.params?.seq || response.seq);
      const pending = $$('.message-bubble', feed)
        .find((item) => item._tinodeMessage === pendingMessage);
      traceTinodeEvent('publish-ack', {
        topic: publishTopic?.name || null,
        conversationId: publishConversationId,
        ownUid: getCurrentTinodeUserId() || null,
        from: response.from || null,
        seq: Number.isSafeInteger(confirmedSequence) ? confirmedSequence : null,
        pendingFound: Boolean(pending),
        responseHasParams: Boolean(response.params),
        responseKeys: Object.keys(response),
        hasAttachment: Boolean(file),
      });
      if (Number.isSafeInteger(confirmedSequence) && confirmedSequence > 0) {
        if (pending && selectedTopic === publishTopic) {
          confirmPendingMessage(
            feed,
            pending,
            confirmedSequence,
            response.ts || pendingMessage.ts,
            publishTopic,
          );
          refreshOwnReadReceipts(publishTopic);
        } else {
          const alreadyReconciled = $$('.message-bubble', feed).some((item) => (
            Number(item.dataset.seq) === confirmedSequence
          ));
          if (!alreadyReconciled) {
            traceTinodeEvent('publish-ack-unmatched', {
              topic: publishTopic?.name || null,
              conversationId: publishConversationId,
              seq: confirmedSequence,
              currentTopic: selectedTopic?.name || null,
            });
          }
        }
      } else {
        traceTinodeEvent('publish-ack-without-sequence', {
          topic: publishTopic?.name || null,
          conversationId: publishConversationId,
          responseKeys: Object.keys(response),
          paramsKeys: Object.keys(response.params || {}),
        });
      }
      input.value = '';
      clearAttachment();
    } catch (error) {
      const pending = $$('.message-bubble--pending', feed)
        .find((item) => item._tinodeMessage === pendingMessage);
      if (pending && !error.deliveryUnknown && !error.deliveryConfirmed) {
        pending.classList.add('message-bubble--failed');
        pending.classList.remove('message-bubble--pending');
        if (pending._localPreviewUrl) {
          URL.revokeObjectURL(pending._localPreviewUrl);
          delete pending._localPreviewUrl;
        }
      }
      if (error.deliveryConfirmed) {
        input.value = '';
        clearAttachment();
      }
      show(error.deliveryUnknown
        ? error.message
        : error.message || 'Не удалось отправить сообщение', 'error');
    } finally {
      submit.disabled = false;
      input.focus();
    }
  });
}

document.addEventListener('DOMContentLoaded', () => { void start(); });