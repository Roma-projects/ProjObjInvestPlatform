/** Messaging API helpers, Tinode SDK connection and notification WebSocket. */
import { API_BASE, apiRequest, getAccessToken } from './api.js';
import { issueNotificationTicket } from './notifications.js';

let tinodeClient;
let tinodeReady;
let currentUserId;
let tinodeApiKey;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const ALLOWED_ATTACHMENT_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf', 'text/plain']);
const ALLOWED_ATTACHMENT_EXTENSIONS = /\.(?:jpe?g|png|gif|webp|pdf|txt)$/i;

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

export function getTinode() {
  if (!tinodeReady) {
    const pending = connectTinode().catch((error) => {
      if (tinodeReady === pending) tinodeReady = null;
      throw error;
    });
    tinodeReady = pending;
  }
  return tinodeReady;
}

async function connectTinode() {
  if (!getAccessToken()) throw new Error('Для подключения к сообщениям войдите в аккаунт');
  await loadTinodeSdk();
  const cfg = await apiRequest(API_BASE.messaging, '/api/messages/tinode-config');
  tinodeApiKey = cfg.api_key;
  const Tinode = window.tinode?.Tinode || window.tinode?.default || window.Tinode;
  if (!Tinode) throw new Error('Tinode SDK не загружен. Обновите страницу или повторите позже.');

  const client = new Tinode({
    appName: 'MieroVenture',
    apiKey: cfg.api_key,
    host: `${location.host}/tinode`,
    secure: location.protocol === 'https:',
    transport: 'ws',
    persist: true,
  });
  tinodeClient = client;
  await client.connect();
  await client.login('basic', btoa(unescape(encodeURIComponent(getAccessToken()))));
  currentUserId = client.getCurrentUserID();
  client.onDisconnect = () => {
    if (tinodeClient !== client) return;
    tinodeReady = null;
    tinodeClient = null;
    currentUserId = null;
  };
  return client;
}

function loadTinodeSdk() {
  if (window.tinode?.Tinode || window.Tinode) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/vendor/tinode/tinode.prod.js';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Не удалось загрузить библиотеку чата'));
    document.head.append(script);
  });
}

export function getCurrentTinodeUserId() {
  return currentUserId;
}

export async function downloadAttachment(ref) {
  const tinode = await getTinode();
  const token = tinode.getAuthToken()?.token;
  if (!token || typeof ref !== 'string' || !/^\/(?:tinode\/)?v0\/file\/s\//.test(ref)) {
    throw new Error('Некорректная ссылка на вложение');
  }
  const path = ref.startsWith('/tinode/') ? ref : `/tinode${ref}`;
  const response = await fetch(path, {
    headers: {
      'X-Tinode-APIKey': tinodeApiKey,
      'X-Tinode-Auth': `Token ${token}`,
    },
    credentials: 'same-origin',
  });
  if (!response.ok) throw new Error('Не удалось загрузить вложение');
  return URL.createObjectURL(await response.blob());
}

function decodeBase64Url(value) {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function encodeBase64Url(bytes) {
  const binary = String.fromCharCode(...bytes);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function peerUidFromP2pName(topicName, ownUid) {
  if (topicName?.startsWith('usr')) return topicName === ownUid ? null : topicName;
  if (!topicName?.startsWith('p2p') || !ownUid?.startsWith('usr')) return null;
  try {
    const bytes = decodeBase64Url(topicName.slice(3));
    if (bytes.length !== 16) return null;
    const first = `usr${encodeBase64Url(bytes.slice(0, 8))}`;
    const second = `usr${encodeBase64Url(bytes.slice(8, 16))}`;
    return first === ownUid ? second : second === ownUid ? first : null;
  } catch {
    return null;
  }
}

export function getConversations() {
  return getTinode().then(async (tinode) => {
    const me = tinode.getMeTopic();
    me.onSubsUpdated = () => window.dispatchEvent(new Event('tinode:contacts-updated'));
    me.onMetaSub = () => window.dispatchEvent(new Event('tinode:contacts-updated'));
    await me.subscribe({ desc: {}, sub: { limit: 100 } });
    const contacts = [];
    me.contacts((topic) => { if (topic.getType() === 'p2p') contacts.push(topic); });
    const items = await Promise.all(contacts.map(async (topic) => {
      const peerUid = topic.name.startsWith('usr')
        ? topic.name
        : peerUidFromP2pName(topic.name, currentUserId);
      if (!peerUid) return null;
      const identity = await apiRequest(API_BASE.messaging, `/api/messages/identity/by-tinode/${encodeURIComponent(peerUid)}`).catch(() => null);
      if (!identity) return null;
      const messages = [];
      topic.messages((message) => messages.push(message));
      const lastMessage = messages.at(-1);
      return {
        id: identity?.user_id || peerUid,
        participant_id: identity?.user_id || peerUid,
        tinode_uid: peerUid,
        tinode_topic: topic.name,
        title: [identity.first_name, identity.last_name].filter(Boolean).join(' ') || 'Пользователь',
        unread_count: topic.unread || 0,
        last_message_at: topic.touched,
        last_message: lastMessage ? { text: messageText(lastMessage.content), seq: lastMessage.seq } : null,
      };
    }));
    const visible = items.filter(Boolean);
    visible.sort((a, b) => new Date(b.last_message_at || 0) - new Date(a.last_message_at || 0));
    return { items: visible };
  });
}

export async function getConversation(peerUid, handlers = {}) {
  const tinode = await getTinode();
  let tinodeUid = peerUid;
  let title = '';
  if (/^[0-9a-f-]{36}$/i.test(String(peerUid))) {
    const mapping = await apiRequest(API_BASE.messaging, `/api/messages/identity/${encodeURIComponent(peerUid)}`);
    tinodeUid = mapping.tinode_uid;
    title = [mapping.first_name, mapping.last_name].filter(Boolean).join(' ');
  } else if (String(peerUid).startsWith('usr')) {
    // A Tinode `usr...` identifier is a one-to-one topic alias; SDK resolves it to p2p.
    tinodeUid = peerUid;
  }
  const topic = tinode.getTopic(tinodeUid);
  topic.onData = (message) => handlers.onData?.(message, topic);
  topic.onMetaDesc = (message) => handlers.onMetaDesc?.(message, topic);
  await topic.subscribe({ desc: {}, data: { since: 0, limit: 100 } });
  return { topic, messages: collectMessages(topic), peer: topic.p2pPeerDesc?.(), title };
}

export async function getTinodePeerForUser(userId) {
  const mapping = await apiRequest(API_BASE.messaging, `/api/messages/identity/${encodeURIComponent(userId)}`);
  return {
    uid: mapping.tinode_uid,
    first_name: mapping.first_name,
    last_name: mapping.last_name,
    title: [mapping.first_name, mapping.last_name].filter(Boolean).join(' '),
  };
}

export async function provisionTinodeAccount() {
  if (!getAccessToken()) return false;
  const tinode = await getTinode();
  const uid = tinode.getCurrentUserID();
  if (!uid || !uid.startsWith('usr')) {
    throw new Error('Tinode не подтвердил вход в аккаунт');
  }
  const cfg = await apiRequest(API_BASE.messaging, '/api/messages/tinode-config');
  if (cfg.tinode_uid !== uid) {
    throw new Error('Не удалось связать учётную запись приложения с Tinode');
  }
  return true;
}

function collectMessages(topic) {
  const messages = [];
  topic.messages((message) => messages.push(message));
  return messages;
}

export async function markMessagesRead(topic) {
  const highest = collectMessages(topic).reduce((max, message) => Math.max(max, message.seq || 0), 0);
  if (highest) topic.noteRead(highest);
}

export async function sendMessage(topic, text, file = null) {
  const tinode = await getTinode();
  let content = text;
  let attachments;
  if (file) {
    if (file.size > MAX_ATTACHMENT_BYTES) throw new Error('Размер вложения не должен превышать 8 МБ.');
    const mime = file.type.toLowerCase();
    if (!ALLOWED_ATTACHMENT_EXTENSIONS.test(file.name) || (mime && !ALLOWED_ATTACHMENT_TYPES.has(mime))) {
      throw new Error('Можно прикрепить только изображение (JPG, PNG, GIF, WebP), PDF или TXT.');
    }
    const ref = await tinode.getLargeFileHelper().upload(file);
    const entity = {
      tp: 'EX',
      data: { mime: file.type || 'application/octet-stream', name: file.name, ref, size: file.size },
    };
    content = { txt: text || file.name, fmt: [{ at: -1, key: 0, len: 1 }], ent: [entity] };
    attachments = [ref];
  }
  if (attachments) return tinode.publishMessage(tinode.createMessage(topic.name, content, false), attachments);
  const result = await tinode.publish(topic.name, content, false);
  return result;
}

export async function attachmentBlobUrl(ref) {
  const tinode = await getTinode();
  const token = tinode.getAuthToken()?.token;
  if (!token || !ref?.startsWith('/tinode/v0/file/s/')) throw new Error('Невалидная ссылка на вложение');
  const response = await fetch(ref, {
    headers: {
      'X-Tinode-APIKey': tinode._apiKey,
      'X-Tinode-Auth': `Token ${token}`,
    },
    credentials: 'same-origin',
  });
  if (!response.ok) throw new Error('Не удалось загрузить вложение');
  return URL.createObjectURL(await response.blob());
}

/** The access token stays in the authenticated API request; the WS URL carries no credentials. */
export async function connectNotifications(handlers = {}) {
  if (!getAccessToken()) throw new Error('Для подключения к уведомлениям войдите в аккаунт');
  const { ticket } = await issueNotificationTicket();
  if (!ticket) throw new Error('Не удалось получить ключ подключения к уведомлениям');
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${protocol}//${location.host}/ws/notifications`);
  socket.onopen = () => socket.send(JSON.stringify({ type: 'authenticate', ticket }));
  socket.onclose = (event) => handlers.onClose?.(event);
  socket.onerror = (event) => handlers.onError?.(event);
  socket.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      handlers.onError?.(new Error('Сервер прислал некорректное событие'));
      return;
    }
    if (message?.type === 'ready') {
      handlers.onOpen?.();
      return;
    }
    if (message?.type === 'error') {
      handlers.onError?.(new Error('Не удалось подключить уведомления'));
      return;
    }
    handlers.onEvent?.(message);
  };
  return socket;
}
