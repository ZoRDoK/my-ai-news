/** Тонкий клиент локального camofox-browser (127.0.0.1:9377): вкладки по
 *  tabId, userId ai-news — тот же, что у X-путей; см. skill camofox-web-search.
 *  Используется как бэкенд отката отрендеренных X-страниц (X_BROWSER=camofox). */

const CAMOFOX_URL = 'http://127.0.0.1:9377';

export const CAMOFOX_USER_ID = 'ai-news';

export async function camofoxRequest<T>(path: string, init: RequestInit, timeoutMs = 15_000): Promise<T> {
  const response = await fetch(`${CAMOFOX_URL}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`camofox ${path} HTTP ${response.status}`);
  return (await response.json()) as T;
}