// W32: адрес аккаунта Google для подсказки login_hint («Продолжить» без выбора аккаунта).
// Один GET к userinfo с текущим токеном (scope userinfo.email). Возвращает адрес или null;
// ошибки не пробрасываются: без подсказки вход просто покажет выбор аккаунта.
export const USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';

export async function fetchAccountEmail({ getAccessToken, fetchImpl = globalThis.fetch?.bind(globalThis) } = {}) {
  const token = typeof getAccessToken === 'function' ? getAccessToken() : null;
  if (!token || typeof fetchImpl !== 'function') return null;
  try {
    const response = await fetchImpl(USERINFO_URL, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', referrerPolicy: 'no-referrer' });
    if (!response?.ok) return null;
    const body = await response.json();
    return body?.email_verified === true && typeof body.email === 'string' ? body.email : null;
  } catch {
    return null;
  }
}
