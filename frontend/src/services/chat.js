/** Messaging API helpers, Tinode SDK connection and notification WebSocket. */
import { API_BASE, apiRequest, getAccessToken } from './api.js';
import { issueNotificationTicket } from './notifications.js';

let tinodeClient;
let tinodeReady;
let currentUserId;
let tinodeApiKey;
let meSubscriptionsLoaded = false;
let meSubscriptionsPromise = null;
let loadingMeSubscriptions = false;
let conversationMetadataLoads = 0;
let reconnectPromise = null;
const activeTopics = new Map();
const conversationHandlersByTopic = new WeakMap();
const identitiesByUid = new Map();
const peerReadSequences = new Map();
const INITIAL_MESSAGE_LIMIT = 30;
const MESSAGE_PAGE_SIZE = 30;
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
    // Conversation history is loaded from Tinode on demand. Its local IndexedDB
    // cache can replay stale subscription/message rows and emit constraint
    // errors during metadata sync, so keep the server as the source of truth.
    persist: false,
  });
  tinodeClient = client;
  let initialLoginCompleted = false;
  client.onConnect = () => {
    if (initialLoginCompleted && client.getCurrentUserID() && !client.isAuthenticated() && !reconnectPromise) {
      reconnectPromise = restoreTinodeConnection(client).catch((error) => {
        window.dispatchEvent(new CustomEvent('tinode:connection', { detail: { connected: false, error } }));
      }).finally(() => {
        reconnectPromise = null;
      });
    }
  };
  client.onDisconnect = (error) => {
    if (tinodeClient !== client) return;
    meSubscriptionsLoaded = false;
    window.dispatchEvent(new CustomEvent('tinode:connection', { detail: { connected: false, error } }));
  };
  await client.connect();
  await client.login('basic', btoa(unescape(encodeURIComponent(getAccessToken()))));
  initialLoginCompleted = true;
  currentUserId = client.getCurrentUserID();
  window.dispatchEvent(new CustomEvent('tinode:connection', { detail: { connected: true } }));
  return client;
}

async function restoreTinodeConnection(client) {
  const token = client.getAuthToken()?.token;
  if (!token) throw new Error('Сеанс чата истёк. Обновите страницу и войдите снова.');
  await client.login('token', token);
  const me = client.getMeTopic();
  loadingMeSubscriptions = true;
  try {
    await me.subscribe();
    await me.getMeta({ what: 'sub', sub: { limit: 100 } });
  } finally {
    loadingMeSubscriptions = false;
  }
  meSubscriptionsLoaded = true;
  await Promise.all([...activeTopics.values()].map(async (topic) => {
    const peerUid = peerUidForTopic(topic, currentUserId);
    await topic.subscribe();
    await topic.getMeta({
      what: peerUid ? 'data sub' : 'data',
      ...(peerUid ? { sub: { user: peerUid } } : {}),
      data: { since: (topic.maxMsgSeq?.() || 0) + 1, limit: MESSAGE_PAGE_SIZE },
    });
  }));
  window.dispatchEvent(new CustomEvent('tinode:connection', { detail: { connected: true } }));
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
  const authenticatedUid = tinodeClient?.getCurrentUserID?.();
  if (authenticatedUid) currentUserId = authenticatedUid;
  return currentUserId;
}

export function isMessageFromCurrentUser(message) {
  if (typeof message?.from !== 'string' || !message.from) return false;
  const uid = getCurrentTinodeUserId();
  return Boolean(uid && (
    message.from === uid
    || tinodeClient?.isMe?.(message.from)
  ));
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

function peerUidForTopic(topic, ownUid) {
  const canonicalPeer = peerUidFromP2pName(topic.name, ownUid);
  if (canonicalPeer) return canonicalPeer;
  const describedPeer = topic.p2pPeerDesc?.()?.user;
  return typeof describedPeer === 'string' && describedPeer.startsWith('usr') && describedPeer !== ownUid
    ? describedPeer
    : null;
}

export function getConversations() {
  return getTinode().then(async (tinode) => {
    const me = tinode.getMeTopic();
    me.onSubsUpdated = () => {
      if (!loadingMeSubscriptions && conversationMetadataLoads === 0 && meSubscriptionsLoaded) {
        window.dispatchEvent(new Event('tinode:contacts-updated'));
      }
    };
    me.onContactUpdate = (what) => {
      if (what === 'msg') window.dispatchEvent(new CustomEvent('tinode:contacts-updated', { detail: { what } }));
    };
    if (!meSubscriptionsLoaded && !meSubscriptionsPromise) {
      meSubscriptionsPromise = (async () => {
        loadingMeSubscriptions = true;
        if (!me.isSubscribed()) {
          await me.subscribe();
        }
        await me.getMeta({ what: 'sub', sub: { limit: 100 } });
        meSubscriptionsLoaded = true;
      })().finally(() => {
        loadingMeSubscriptions = false;
        meSubscriptionsPromise = null;
      });
    }
    if (meSubscriptionsPromise) await meSubscriptionsPromise;
    const contactsByName = new Map();
    // Tinode stores P2P subscriptions under canonical `p2p...` names, while
    // the `me` metadata response may instead expose the peer's `usr...` alias.
    // Collect both formats: the alias is what me.contacts() recognizes and
    // the canonical topic is needed for older stored conversations.
    me.contacts((topic) => {
      if (topic.name?.startsWith('usr') && topic.name !== currentUserId && topic.getType?.() === 'p2p') {
        contactsByName.set(topic.name, topic);
      }
    });
    tinode.mapTopics((topic) => {
      if (topic.name?.startsWith('p2p')
        || (topic.name?.startsWith('usr') && topic.name !== currentUserId && topic.getType?.() === 'p2p')) {
        contactsByName.set(topic.name, topic);
      }
    });
    const contacts = [...contactsByName.values()];
    const items = await Promise.all(contacts.map(async (topic) => {
      const peerUid = peerUidForTopic(topic, currentUserId);
      let identity = null;
      if (peerUid) {
        if (identitiesByUid.has(peerUid)) {
          identity = await identitiesByUid.get(peerUid);
        } else {
          const identityRequest = apiRequest(API_BASE.messaging, `/api/messages/identity/by-tinode/${encodeURIComponent(peerUid)}`)
            .catch((error) => {
              // An unlinked legacy Tinode identity must not hide every other chat.
              // Fail visibly for real service/network errors, but keep this topic on 404.
              if (error.status === 404) return null;
              identitiesByUid.delete(peerUid);
              throw error;
            });
          identitiesByUid.set(peerUid, identityRequest);
          identity = await identityRequest;
        }
      }
      const lastMessage = topic.latestMessage?.();
      const title = [identity?.first_name, identity?.last_name].filter(Boolean).join(' ')
        || topic.p2pPeerDesc?.()?.public?.fn
        || 'Пользователь';
      return {
        id: identity?.user_id || peerUid || topic.name,
        participant_id: identity?.user_id || peerUid || topic.name,
        tinode_uid: peerUid,
        tinode_topic: topic.name,
        title,
        avatar: identity?.avatar || null,
        is_moderator: identity?.role === 'moderator',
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
    if (peerUid === currentUserId) throw new Error('Нельзя открыть диалог с собственной учётной записью.');
    tinodeUid = peerUid;
  } else if (String(peerUid).startsWith('p2p')) {
    const resolvedPeer = peerUidFromP2pName(peerUid, currentUserId);
    // Newer canonical names encode both UIDs; legacy P2P names may not.
    // Keep legacy topics addressable by their actual Tinode topic name.
    tinodeUid = resolvedPeer || peerUid;
  }
  const topic = tinode.getTopic(tinodeUid);
  let topicHandlers = conversationHandlersByTopic.get(topic);
  if (!topicHandlers) {
    topicHandlers = { current: handlers, previousOnData: topic.onData };
    topicHandlers.onData = (message) => {
      // Other UI owners (e.g. the global navigation badge) may also subscribe
      // to this cached topic. Keep their callback, but install our dispatcher
      // only once so repeated opens don't stack stale handlers and duplicate
      // render side effects.
      if (typeof topicHandlers.previousOnData === 'function') {
        topicHandlers.previousOnData.call(topic, message, topic);
      }
      topicHandlers.current.onData?.(message, topic);
    };
    topicHandlers.onMetaDesc = (message) => topicHandlers.current.onMetaDesc?.(message, topic);
    topicHandlers.onInfo = (info) => topicHandlers.current.onInfo?.(info, topic);
    topicHandlers.onMetaSub = (subscription) => topicHandlers.current.onMetaSub?.(subscription, topic);
    conversationHandlersByTopic.set(topic, topicHandlers);
  }
  topicHandlers.current = handlers;
  topic.onData = topicHandlers.onData;
  topic.onMetaDesc = topicHandlers.onMetaDesc;
  topic.onInfo = topicHandlers.onInfo;
  topic.onMetaSub = topicHandlers.onMetaSub;
  // Subscribing may synchronously update the `me` topic's contact list. Suppress
  // that local update while opening metadata so it cannot recursively refresh
  // conversations and hammer the identity endpoint.
  conversationMetadataLoads += 1;
  try {
    await topic.subscribe();
    // Read only the most recent page on open; older messages are fetched on demand.
    const peerUid = peerUidForTopic(topic, currentUserId);
    await topic.getMeta({
      what: 'desc sub data',
      desc: {},
      sub: peerUid ? { user: peerUid } : { limit: 1 },
      data: { limit: INITIAL_MESSAGE_LIMIT },
    });
  } finally {
    conversationMetadataLoads -= 1;
  }
  activeTopics.set(topic.name, topic);
  return {
    topic,
    messages: collectMessages(topic)
      .sort((first, second) => first.seq - second.seq)
      .slice(-INITIAL_MESSAGE_LIMIT),
    peer: topic.p2pPeerDesc?.(),
    title,
  };
}

export async function loadEarlierMessages(topic, beforeSeq, limit = MESSAGE_PAGE_SIZE) {
  const before = Number(beforeSeq);
  if (!Number.isInteger(before) || before <= 1) return { messages: [], hasEarlier: false };
  await topic.getMeta({ what: 'data', data: { before, limit } });
  const older = collectMessages(topic)
    .filter((message) => message.seq < before)
    .sort((first, second) => first.seq - second.seq);
  const messages = older.slice(-limit);
  return { messages, hasEarlier: messages.length === limit && messages[0].seq > 1 };
}

export function getPeerReadSequence(topic) {
  if (!topic) return 0;
  const peerUid = peerUidForTopic(topic, currentUserId);
  const eventReadState = peerReadSequences.get(topic.name);
  const eventReadSequence = eventReadState
    && (!peerUid || eventReadState.peerUid === peerUid)
    ? eventReadState.read
    : 0;
  // Do not read topic.p2pPeerDesc().read or the live subscriber object here:
  // Tinode mutates those objects for locally synthesized `_noForwarding`
  // read events when this client views incoming messages. They are not a
  // receipt from the peer. Only retain server subscription metadata received
  // via onMetaSub and actual remote `info/read` events.
  return eventReadSequence;
}

export function updatePeerReadSequenceFromSubscription(topic, subscription) {
  if (!topic || !subscription || typeof subscription.user !== 'string') return false;
  const peerUid = peerUidForTopic(topic, getCurrentTinodeUserId());
  const sequence = Number(subscription.read);
  if (!peerUid || subscription.user !== peerUid || !Number.isSafeInteger(sequence) || sequence <= 0) return false;

  const previous = peerReadSequences.get(topic.name);
  if (previous?.peerUid === peerUid && previous.read >= sequence) return false;
  peerReadSequences.set(topic.name, { peerUid, read: sequence });
  return true;
}

export function updatePeerReadSequence(topic, info) {
  // The bundled Tinode SDK synthesizes a local `read` info after every
  // incoming peer message (_noForwarding: true). That describes this client's
  // read of the peer's message, not the peer's read of our outgoing messages.
  if (!topic || info?.what !== 'read' || info._noForwarding) return false;
  const peerUid = peerUidForTopic(topic, getCurrentTinodeUserId());
  const sequence = Number(info.seq);
  // A receipt is authoritative only when it comes from the UID encoded in the
  // P2P topic/peer descriptor, never from this client's own UID.
  const isPeer = Boolean(info.from && info.from !== getCurrentTinodeUserId()
    && info.from === peerUid);
  if (!isPeer || !Number.isSafeInteger(sequence) || sequence <= 0) return false;

  const previous = peerReadSequences.get(topic.name);
  if (previous?.peerUid === info.from && previous.read >= sequence) return false;
  peerReadSequences.set(topic.name, { peerUid: info.from, read: sequence });
  return true;
}

export function isMessageReadByPeer(topic, messageSeq) {
  const sequence = Number(messageSeq);
  if (!topic || !Number.isInteger(sequence) || sequence <= 0) return false;
  // Do not use msgReadCount here: it counts every cached subscription, and a
  // local/self subscription can otherwise make an outgoing message look read.
  return getPeerReadSequence(topic) >= sequence;
}

export function deactivateConversation(topic) {
  if (!topic || activeTopics.get(topic.name) !== topic) return;
  activeTopics.delete(topic.name);
  if (topic.isSubscribed?.()) topic.leaveDelayed(false, 1000);
}

export async function getTinodePeerForUser(userId) {
  const mapping = await apiRequest(API_BASE.messaging, `/api/messages/identity/${encodeURIComponent(userId)}`);
  return {
    uid: mapping.tinode_uid,
    first_name: mapping.first_name,
    last_name: mapping.last_name,
    title: [mapping.first_name, mapping.last_name].filter(Boolean).join(' '),
    avatar: mapping.avatar || null,
    is_moderator: mapping.role === 'moderator',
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
  const highest = topic.maxMsgSeq?.() || collectMessages(topic).reduce((max, message) => Math.max(max, message.seq || 0), 0);
  if (highest) topic.noteRead(highest);
}

export async function sendMessage(topic, text, file = null, recipientUserId = null) {
  const tinode = await getTinode();
  if (!topic?.name || !topic.isSubscribed?.()) {
    throw new Error('Диалог отключён от сервера. Выберите диалог ещё раз и повторите отправку.');
  }
  const peerUid = peerUidForTopic(topic, currentUserId);
  const recipientId = recipientUserId || (peerUid ? (await apiRequest(
    API_BASE.messaging,
    `/api/messages/identity/by-tinode/${encodeURIComponent(peerUid)}`,
  )).user_id : null);
  if (!recipientId || !/^[0-9a-f-]{36}$/i.test(String(recipientId))) {
    throw new Error('Не удалось надёжно определить получателя сообщения. Обновите диалог и повторите отправку.');
  }
  // Queue the application notification independently: it must never delay
  // either Tinode publication or the UI's sent check.
  const enqueueNotification = (seq) => {
    void apiRequest(API_BASE.messaging, '/api/messages/notifications', {
      method: 'POST',
      body: JSON.stringify({ recipient_id: recipientId, message_id: `${topic.name}:${seq || ''}` }),
    }).catch((error) => {
      console.warn('Не удалось отправить системное уведомление о новом сообщении.', error);
    });
  };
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
  try {
    // The optimistic bubble is finalized from this publish ACK in messages.js.
    // Suppress Tinode's second onData echo so the sender does not render a
    // second copy or wait on the echo before showing the sent receipt.
    const response = attachments
      ? await topic.publishMessage(tinode.createMessage(topic.name, content, true))
      : await topic.publish(content, true);
    // Topic.publishMessage in the installed SDK catches publish failures and
    // resolves undefined after marking its local message as failed.
    if (!response) {
      const timeout = new Error('Сервер чата не подтвердил отправку. Проверьте, появилось ли сообщение, прежде чем отправлять его повторно.');
      timeout.code = 504;
      timeout.deliveryUnknown = true;
      throw timeout;
    }
    enqueueNotification(Number(response.params?.seq || response.seq));
    return response;
  } catch (error) {
    if (error?.code === 504 || error?.message === 'timeout') {
      const timeout = new Error('Сервер чата не подтвердил отправку вовремя. Проверьте, появилось ли сообщение, прежде чем отправлять его повторно.');
      timeout.code = 504;
      timeout.deliveryUnknown = true;
      throw timeout;
    }
    throw error;
  }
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
