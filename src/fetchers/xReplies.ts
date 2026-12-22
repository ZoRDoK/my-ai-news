/** X replies for on-demand summaries via the locally rendered browser
 *  (see renderedPage.ts: agent-browser by default, camofox rollback via
 *  X_BROWSER).
 *
 *  The guest GraphQL TweetDetail endpoint answers 403 without a login, but the
 *  rendered conversation page still shows the top replies to a logged-out
 *  browser context (verified 2026-10-01); plain HTTP fetchers get the login
 *  wall. Best-effort: any failure returns [] and the summary falls back to the
 *  tweet text alone. */

import { createLogger } from '../logger';
import { fetcherConfig } from './config';
import { openRenderedPage, serializeRendered, type RenderedPage } from './renderedPage';

const logger = createLogger('x-replies');

export interface XReply {
  handle: string;
  text: string;
  likes: number;
}

/** When enabled, use a dedicated session, never the desktop browser profile. */
const SESSION_KEY = 'x-replies';
const RENDER_POLL_MS = 2_000;
/** The conversation is server-rendered: one evaluate is normally enough, the
 *  retries only cover a slow hydration. */
const RENDER_ATTEMPTS = 3;

/** New x-web DOM (no data-testid): the tweet body is the div/span carrying
 *  whitespace-pre-wrap; the timestamp <a> has the same class, so the selector
 *  stays on div/span to exclude it. */
const EXTRACT_EXPRESSION = `(() => {
  return [...document.querySelectorAll('article')].map((article) => {
    const handle = article.querySelector('img[alt^="@"]')?.getAttribute('alt') ?? '';
    const link = article.querySelector('a[href*="/status/"]')?.getAttribute('href') ?? '';
    const text = article.querySelector('div[class*="whitespace-pre-wrap"], span[class*="whitespace-pre-wrap"]')?.innerText?.trim() ?? '';
    const likes = article.querySelector('button[aria-label="Like"]')?.innerText?.trim() ?? '';
    return { handle, link, likes, text };
  }).filter((row) => row.text);
})()`;

interface RawArticle {
  handle?: string;
  link?: string;
  likes?: string;
  text?: string;
}

/** "47" / "1.2K" / "3.6K" / "1M" → number; anything else → 0. */
export function parseLikes(raw: string | undefined): number {
  const match = /^([\d.]+)\s*([KkMm])?$/.exec((raw ?? '').trim());
  if (!match) return 0;
  const value = Number(match[1]);
  if (Number.isNaN(value)) return 0;
  const multiplier = match[2] ? (match[2].toLowerCase() === 'k' ? 1_000 : 1_000_000) : 1;
  return Math.round(value * multiplier);
}

/** Pure mapping: drop the focal tweet and blank rows, rank by likes, cap. */
export function toReplies(rows: RawArticle[], tweetId: string, limit: number): XReply[] {
  return rows
    .filter((row) => (row.text ?? '').trim().length > 0 && !(row.link ?? '').includes(tweetId))
    .map((row) => ({ handle: row.handle ?? '', text: (row.text ?? '').trim(), likes: parseLikes(row.likes) }))
    .sort((a, b) => b.likes - a.likes)
    .slice(0, limit);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function fetchXReplies(tweetId: string, limit: number): Promise<XReply[]> {
  if (!fetcherConfig.xProfileEnabled) return Promise.resolve([]);

  return serializeRendered(async () => {
    let page: RenderedPage | null = null;
    try {
      page = await openRenderedPage(`https://x.com/i/status/${tweetId}`, SESSION_KEY);

      // The conversation is server-rendered, so the first evaluate usually has
      // every reply; retry briefly in case hydration is slow.
      let best: XReply[] = [];
      for (let attempt = 1; attempt <= RENDER_ATTEMPTS; attempt += 1) {
        const rows = await page.evaluate<RawArticle[] | null>(EXTRACT_EXPRESSION);
        best = toReplies(rows ?? [], tweetId, limit);
        if (best.length > 0) return best;
        if (attempt < RENDER_ATTEMPTS) await sleep(RENDER_POLL_MS);
      }
      return best;
    } catch (error) {
      logger.warn(
        { err: error, tweetId },
        'rendered replies failed; summarizing the tweet alone',
      );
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
