/** X профиль-страница через локальный отрендеренный браузер (см.
 *  renderedPage.ts: agent-browser по умолчанию, camofox — откат через
 *  X_BROWSER): свежий листинг твитов с лайками в одном ответе, без логина
 *  и без guest-токена. Браузерный контекст не ловит ни guest-429/заморозку
 *  api.x.com, ни баны RSS-зеркал (проба 2026-10-12: статьи с Like=2.5K на
 *  @opencode при замороженном guest и забаненных зеркалах). Страница
 *  сервер-рендерена; скролл добирает статьи ниже первого экрана. */

import { createLogger } from '../logger';
import { fetcherConfig } from './config';
import { openRenderedPage, serializeRendered, type RenderedPage } from './renderedPage';
import { parseLikes } from './xReplies';

const logger = createLogger('x-profile');

export interface ProfileTweet {
  id: string;
  text: string;
  url: string;
  publishedAt: Date | null;
  likes: number | null;
}

const SESSION_KEY = 'x-profile';
const RENDER_POLL_MS = 2_000;
/** Первый evaluate берёт первый экран, ещё до двух скроллов добирают хвост;
 *  больше не нужно: дисплейные лимиты 5–10. */
const MAX_SWEEPS = 3;

export interface RawProfileArticle {
  handle?: string;
  link?: string;
  text?: string;
  likes?: string;
}

/** Миллисекунды twitter-эпохи из snowflake-статуса (id >> 22 + epoch). */
const TWITTER_EPOCH_MS = 1_288_834_974_657;

export function twitterSnowflakeDate(id: string): Date | null {
  if (!/^\d{1,19}$/.test(id)) return null;
  try {
    const ms = Number((BigInt(id) >> 22n) + BigInt(TWITTER_EPOCH_MS));
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  } catch {
    return null;
  }
}

/** Чистый маппер: статьи профильной страницы → строки листинга. Пропускает
 *  строки без статус-ссылки или текста, дедуплицирует по id, срезает до
 *  limit; лайки берёт с кнопки Like, неизвестное остаётся null (не 0). */
export function toProfileTweets(rows: RawProfileArticle[], username: string, limit: number): ProfileTweet[] {
  const byId = new Map<string, ProfileTweet>();
  for (const row of rows) {
    const id = (row.link ?? '').match(/\/status\/(\d+)/)?.[1];
    const text = (row.text ?? '').trim();
    if (!id || text.length === 0 || byId.has(id)) continue;
    const likesRaw = (row.likes ?? '').trim();
    byId.set(id, {
      id,
      text,
      url: `https://x.com/${username}/status/${id}`,
      publishedAt: twitterSnowflakeDate(id),
      likes: likesRaw.length > 0 ? parseLikes(likesRaw) : null,
    });
  }
  return [...byId.values()].slice(0, limit);
}

/* Селекторы без вложенных кавычек: выражение уходит в evaluate как одна
 *  строка (см. пробу 2026-10-12 и xReplies; актуально для обоих бэкендов). */
const EXTRACT_ARTICLES =
  '(() => {' +
  "  const rows = [...document.querySelectorAll('article')].map((article) => {" +
  "    const handle = article.querySelector('img[alt]')?.getAttribute('alt') ?? '';" +
  "    const link = [...article.querySelectorAll('a')].find((a) => (a.getAttribute('href') || '').includes('/status/'))?.getAttribute('href') ?? '';" +
  "    const text = article.querySelector('div[class*=whitespace-pre-wrap], span[class*=whitespace-pre-wrap]')?.innerText ?? '';" +
  "    const likes = [...article.querySelectorAll('button')].map((b) => (b.getAttribute('aria-label') || '') + '=' + (b.innerText || '').trim()).find((s) => /^Like=/.test(s))?.replace(/^Like=/, '') ?? '';" +
  '    return { handle, link, text, likes };' +
  '  });' +
  '  return rows.filter((row) => row.text && row.text.trim().length > 0);' +
  '})()';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Страница профиля x.com/<username>: первые `limit` твитов с лайками.
 *  Best-effort: любая ошибка — пустой массив, вызывающий уйдёт в fallback. */
export function fetchProfileTweets(username: string, limit: number): Promise<ProfileTweet[]> {
  if (!fetcherConfig.xProfileEnabled) return Promise.resolve([]);

  return serializeRendered(async () => {
    let page: RenderedPage | null = null;
    try {
      page = await openRenderedPage(`https://x.com/${username}`, SESSION_KEY);

      const collected: RawProfileArticle[] = [];
      for (let sweep = 1; sweep <= MAX_SWEEPS; sweep += 1) {
        await sleep(sweep === 1 ? 3_000 : RENDER_POLL_MS);
        const rows = await page.evaluate<RawProfileArticle[] | null>(EXTRACT_ARTICLES);
        collected.push(...(rows ?? []));
        if (toProfileTweets(collected, username, limit).length >= limit) break;
        if (sweep < MAX_SWEEPS) await page.scrollDown(3000);
      }

      const tweets = toProfileTweets(collected, username, limit);
      logger.info(`${username}: ${tweets.length} profile tweets via ${fetcherConfig.rendererBackend}`);
      return tweets;
    } catch (error) {
      logger.warn({ err: error, username }, 'rendered profile page failed; falling back');
      return [];
    } finally {
      if (page) {
        await page.close().catch((err: unknown) => {
          logger.debug({ err }, 'rendered page cleanup failed');
        });
      }
    }
  });
}