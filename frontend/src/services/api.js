/** Same-origin API client. Nginx forwards /api/* directly to the API Gateway. */

export const API_BASE = Object.freeze({
  auth: '',
  listings: '',
  search: '',
  messaging: '',
  analytics: '',
  notifications: '',
  moderation: '',
});

const ACCESS_TOKEN_KEY = 'mieroventure.access_token';
let accessToken = typeof sessionStorage === 'undefined'
  ? null
  : sessionStorage.getItem(ACCESS_TOKEN_KEY);
let refreshPromise = null;

export function setAccessToken(token) {
  accessToken = token || null;
  if (typeof sessionStorage === 'undefined') return;
  if (accessToken) sessionStorage.setItem(ACCESS_TOKEN_KEY, accessToken);
  else sessionStorage.removeItem(ACCESS_TOKEN_KEY);
}

export function getAccessToken() {
  return accessToken;
}

async function refreshAccessToken() {
  if (!refreshPromise) {
    refreshPromise = fetch('/api/auth/refresh', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
      .then(async (response) => {
        if (!response.ok) {
          setAccessToken(null);
          return null;
        }
        const data = await response.json();
        setAccessToken(data.access_token);
        return data.access_token;
      })
      .finally(() => { refreshPromise = null; });
  }
  return refreshPromise;
}

/** Понятные пользователю русские тексты для типовых ошибок бэкенда. */
const ERROR_MESSAGES = {
  // auth / identity
  'Invalid login or password': 'Неверный логин или пароль.',
  'Invalid email or password': 'Неверный логин или пароль.',
  'Account is blocked': 'Аккаунт заблокирован. Обратитесь в поддержку.',
  'Reset token is invalid or expired': 'Ссылка для сброса пароля недействительна или устарела.',
  'Current password is incorrect': 'Текущий пароль указан неверно.',
  'Email is already registered': 'Эта почта уже зарегистрирована.',
  // listing
  'Listing not found': 'Объявление не найдено.',
  'Only active or under-review listings can start a new edit': 'Изменить можно только опубликованное или уже проверяемое объявление.',
  'Only draft or published listings can be edited': 'Редактировать можно только черновик или опубликованное объявление.',
  'Files can only be uploaded to a draft': 'Файлы можно загружать только в черновик.',
  'Unknown file field': 'Неизвестное поле файла.',
  'Unsupported file type': 'Неподдерживаемый тип файла.',
  'Maximum 10 additional photos are allowed': 'Можно добавить не более 10 дополнительных фотографий.',
  'Maximum file size is 100 MB': 'Файл слишком большой — максимум 100 МБ.',
  'File is not a valid supported image': 'Файл не является допустимым изображением.',
  'Image content type does not match its contents': 'Тип изображения не соответствует содержимому файла.',
  'Image dimensions exceed the supported limit': 'Изображение слишком большое.',
  'Sanitized image exceeds the supported file size': 'Изображение слишком большое.',
  'Photos can only be replaced on a draft': 'Фотографии можно заменять только в черновике.',
  'Photo not found': 'Фотография не найдена.',
  'Only draft or published listings can be deleted': 'Удалить можно только черновик или опубликованное объявление.',
  'Listing was already submitted': 'Объявление уже отправлено на проверку.',
  'Only archived listings can be restored': 'Восстановить можно только архивное объявление.',
  // moderation / gateway
  'Moderator role required': 'Это действие доступно только модераторам.',
  'Listing management is not available to moderators': 'Модераторам недоступно управление объявлениями.',
  // notifications
  'Authenticated gateway request required': 'Требуется авторизация.',
  'Origin not allowed': 'Источник запроса не разрешён.',
};

const STATUS_MESSAGES = {
  400: 'Проверьте введённые данные.',
  401: 'Требуется вход. Войдите в аккаунт.',
  403: 'У вас нет доступа к этому действию.',
  404: 'Не найдено.',
  409: 'Действие сейчас невозможно. Обновите страницу и попробуйте снова.',
  413: 'Файл слишком большой.',
  415: 'Неподдерживаемый тип файла.',
  422: 'Проверьте правильность заполнения полей.',
  429: 'Слишком много запросов. Подождите немного и попробуйте снова.',
};

const GENERIC_ERROR = 'Что-то пошло не так. Попробуйте ещё раз.';

function hasCyrillic(value) {
  return /[а-яё]/i.test(value);
}

function errorMessage(body, status) {
  if (body && typeof body === 'object') {
    const detail = body.detail;
    if (typeof detail === 'string' && detail.trim()) {
      const key = detail.trim();
      if (Object.hasOwn(ERROR_MESSAGES, key)) return ERROR_MESSAGES[key];
      if (hasCyrillic(key)) return key;
      return STATUS_MESSAGES[status] || GENERIC_ERROR;
    }
    if (detail && typeof detail === 'object') {
      if (Array.isArray(detail.missing_fields)) {
        return 'Заполните все обязательные поля и попробуйте снова.';
      }
      return STATUS_MESSAGES[status] || GENERIC_ERROR;
    }
    if (Array.isArray(body)) {
      return STATUS_MESSAGES[status] || 'Проверьте правильность заполнения полей.';
    }
  }
  if (status >= 500) return GENERIC_ERROR;
  return STATUS_MESSAGES[status] || GENERIC_ERROR;
}

async function parseResponse(response) {
  if (response.status === 204) return null;
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) return response.json();
  const text = await response.text();
  return text ? { detail: text } : null;
}

export async function apiRequest(_baseUrl, path, options = {}) {
  const headers = new Headers(options.headers || {});
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  if (options.body && !isFormData && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('Accept', 'application/json');
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`);

  const response = await fetch(path, {
    ...options,
    headers,
    credentials: options.credentials || 'same-origin',
  });

  const isAuthEndpoint = path.startsWith('/api/auth/');
  if (response.status === 401 && !isAuthEndpoint && options.retryAuth !== false) {
    const renewed = await refreshAccessToken();
    if (renewed) return apiRequest(_baseUrl, path, { ...options, retryAuth: false });
  }

  const data = await parseResponse(response);
  if (!response.ok) {
    const error = new Error(errorMessage(data, response.status));
    error.status = response.status;
    error.detail = data?.detail;
    throw error;
  }
  return data;
}

export async function restoreSession() {
  if (accessToken) return true;
  return Boolean(await refreshAccessToken());
}

export default { API_BASE, apiRequest, getAccessToken, restoreSession, setAccessToken };
