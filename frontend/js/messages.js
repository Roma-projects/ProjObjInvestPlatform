import { getAccessToken, restoreSession } from '../src/services/api.js';
import {
  getConversation,
  getConversations,
  getTinode,
  getCurrentTinodeUserId,
  getTinodePeerForUser,
  downloadAttachment,
  markMessagesRead,
  sendMessage,
} from '../src/services/chat.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

let conversations = [];
let selectedConversation = null;
let selectedTopic = null;
let activeFilter = 'all';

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
    const avatar = document.createElement('span');
    avatar.className = 'conversation-avatar';
    avatar.textContent = (conversation.title || 'П').slice(0, 1).toLocaleUpperCase('ru-RU');
    const detail = document.createElement('span');
    detail.className = 'conversation-details';
    const titleRow = document.createElement('span');
    titleRow.className = 'conversation-row';
    const name = document.createElement('span');
    name.className = 'conversation-title';
    name.textContent = conversation.title || 'Пользователь';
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
    preview.textContent = conversation.last_message?.text || 'Новый диалог';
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

function renderMessage(message) {
  if (!message || !selectedTopic) return;
  const feed = $('#message-feed');
  if (!feed) return;
  const placeholder = $('.chat-empty', feed);
  placeholder?.remove();
  const element = document.createElement('article');
  const currentUid = getCurrentTinodeUserId();
  element.className = `message-bubble${message.from === currentUid ? ' message-bubble--own' : ''}`;
  const paragraph = document.createElement('p');
  paragraph.textContent = message.content?.txt || '';
  element.append(paragraph);
  for (const entity of message.content?.ent || []) {
    if (entity?.tp !== 'EX' || !entity.data?.ref) continue;
    const ref = entity.data.ref;
    if (String(entity.data.mime || '').startsWith('image/')) {
      const image = document.createElement('img');
      image.className = 'message-bubble__attachment';
      image.alt = entity.data.name || 'Вложенное изображение';
      image.loading = 'lazy';
      void downloadAttachment(ref).then((url) => { image.src = url; }).catch(() => {
        image.alt = 'Не удалось загрузить вложенное изображение';
      });
      element.append(image);
    } else {
      const link = document.createElement('a');
      link.className = 'message-bubble__file';
      link.textContent = entity.data.name || 'Открыть файл';
      link.href = '#';
      link.addEventListener('click', async (event) => {
        event.preventDefault();
        try {
          const url = await downloadAttachment(ref);
          const opened = window.open(url, '_blank', 'noopener,noreferrer');
          if (!opened) location.href = url;
        } catch (error) {
          show(error.message, 'error');
        }
      });
      element.append(link);
    }
  }
  const meta = document.createElement('span');
  meta.className = 'message-meta';
  const time = document.createElement('time');
  time.dateTime = message.ts instanceof Date ? message.ts.toISOString() : String(message.ts || '');
  time.textContent = formatMessageTime(message.ts);
  meta.append(time);
  if (message.from === currentUid) {
    const peer = selectedTopic.p2pPeerDesc?.();
    const check = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    check.setAttribute('viewBox', '0 0 12 12');
    check.setAttribute('aria-hidden', 'true');
    check.classList.add('message-check-icon');
    const read = Number(peer?.read || 0) >= Number(message.seq || Infinity);
    check.classList.toggle('message-read', read);
    const firstTick = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    firstTick.setAttribute('d', 'M1.5 6.2 4.1 8.7 9 3.4');
    check.append(firstTick);
    if (read) {
      const secondTick = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      secondTick.setAttribute('d', 'm5.2 7.9 4.8-4.5');
      check.append(secondTick);
    }
    check.setAttribute('aria-label', read ? 'Прочитано' : 'Отправлено');
    meta.append(check);
  }
  element.append(meta);
  feed.append(element);
}

async function openConversation(conversation) {
  selectedConversation = conversation;
  renderConversations();
  const feed = $('#message-feed');
  const heading = $('#conversation-heading');
  const name = $('.conversation-heading__name', heading);
  const avatar = $('#conversation-avatar');
  if (name) name.textContent = conversation.title || 'Пользователь';
  if (avatar) avatar.textContent = (conversation.title || 'П').slice(0, 1).toLocaleUpperCase('ru-RU');
  if (heading) heading.hidden = false;
  empty(feed, 'Загружаем переписку…');
  try {
    const result = await getConversation(conversation.tinode_uid || conversation.participant_id, {
      onData: (message) => {
        if (!message) {
          const messages = [];
          selectedTopic?.messages((item) => messages.push(item));
          feed.replaceChildren();
          messages.forEach(renderMessage);
        } else renderMessage(message);
        feed.scrollTop = feed.scrollHeight;
      },
      onMetaDesc: () => renderConversations(),
    });
    selectedTopic = result.topic;
    const conversationTitle = result.title || conversation.title || result.peer?.public?.fn || 'Пользователь';
    if (name) name.textContent = conversationTitle;
    if (avatar) avatar.textContent = conversationTitle.slice(0, 1).toLocaleUpperCase('ru-RU');
    feed.replaceChildren();
    result.messages.forEach(renderMessage);
    if (!result.messages.length) empty(feed, 'Напишите первое сообщение.');
    feed.scrollTop = feed.scrollHeight;
    await markMessagesRead(result.topic);
    conversation.unread_count = 0;
    renderConversations();
  } catch (error) {
    empty(feed, `Не удалось загрузить переписку: ${error.message}`);
  }
}

async function refreshConversations() {
  conversations = (await getConversations()).items || [];
  renderConversations();
  const requestedUid = decodeURIComponent(location.hash.slice(1));
  const requestedConversation = conversations.find((item) =>
    item.id === requestedUid || item.participant_id === requestedUid || item.tinode_uid === requestedUid,
  );
  if (/^[0-9a-f-]{36}$/i.test(requestedUid) && selectedConversation?.id !== requestedUid) {
    if (requestedConversation) {
      await openConversation(requestedConversation);
      return;
    }
    const peer = await getTinodePeerForUser(requestedUid);
    const selected = { id: requestedUid, participant_id: requestedUid, tinode_uid: peer.uid, title: peer.title };
    selectedConversation = selected;
    await openConversation(selected);
  } else if (requestedUid.startsWith('usr') && selectedConversation?.id !== requestedUid) {
    if (requestedConversation) {
      await openConversation(requestedConversation);
      return;
    }
    const selected = { id: requestedUid, participant_id: requestedUid, tinode_uid: requestedUid, title: 'Пользователь' };
    selectedConversation = selected;
    await openConversation(selected);
  } else if (requestedConversation && selectedConversation?.id !== requestedConversation.id) {
    await openConversation(requestedConversation);
  } else if (!selectedConversation && conversations.length) {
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
    window.addEventListener('tinode:contacts-updated', () => void refreshConversations());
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
  attachButton?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', () => {
    if (attachButton) {
      const filename = fileInput.files?.[0]?.name;
      attachButton.setAttribute('aria-label', filename ? `Прикрепить файл: ${filename}` : 'Прикрепить файл');
      attachButton.title = filename || '';
    }
  });

  $('#message-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!selectedTopic) return show('Сначала выберите диалог.', 'error');
    const input = $('#message-text');
    const text = input.value.trim();
    const file = fileInput?.files?.[0] || null;
    if (!text && !file) return;
    const submit = $('button[type="submit"]', event.currentTarget);
    submit.disabled = true;
    try {
      await sendMessage(selectedTopic, text, file);
      input.value = '';
      if (fileInput) fileInput.value = '';
      if (attachButton) {
        attachButton.setAttribute('aria-label', 'Прикрепить файл');
        attachButton.removeAttribute('title');
      }
    } catch (error) {
      show(error.message || 'Не удалось отправить сообщение', 'error');
    } finally {
      submit.disabled = false;
      input.focus();
    }
  });
}

document.addEventListener('DOMContentLoaded', () => { void start(); });