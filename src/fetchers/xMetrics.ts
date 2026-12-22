/** Like-count lookups via the public fxtwitter embed API — the same free
 *  endpoint the dashboard's click-time engagement card already uses. Called
 *  only from the scheduled X refresh, never from render paths: paced, capped
 *  and best-effort. An id without a known count keeps score null (unknown is
 *  not zero). */

import { createLogger } from '../logger';

const logger = createLogger('x-metrics');

const FX_STATUS_URL = 'https://api.fxtwitter.com/status/';

/** Gap between lookups: fxtwitter is a free third-party, stay polite. */
const LOOKUP_GAP_MS = 300;
/** Upper bound of one pass so a backlog (first run after deploy) cannot turn
 *  into a burst; remaining ids are picked up on the next scheduled refresh. */
const MAX_LOOKUPS_PER_PASS = 30;

/** Payload shape of GET /status/:id — only the fields we read. */
interface FxStatusPayload {
  code?: number;
  tweet?: { likes?: unknown };
}

/** Pure mapping: embed payload → like count, or null when unusable. */
export function parseFxLikes(payload: unknown): number | null {
  const candidate = payload as FxStatusPayload | null;
  if (candidate?.code !== 200) return null;
  const likes = candidate.tweet?.likes;
  return typeof likes === 'number' && Number.isFinite(likes) ? likes : null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Maps numeric tweet ids to their like counts; unknown/failed ids are absent. */
export async function fetchTweetLikes(tweetIds: string[], gapMs: number = LOOKUP_GAP_MS): Promise<Map<string, number>> {
  const likes = new Map<string, number>();
  const uniqueIds = [...new Set(tweetIds)].slice(0, MAX_LOOKUPS_PER_PASS);

  for (const [index, tweetId] of uniqueIds.entries()) {
    if (index > 0) await sleep(gapMs);
    try {
      const response = await fetch(`${FX_STATUS_URL}${tweetId}`, { headers: { accept: 'application/json' } });
      if (response.status === 429 || response.status === 403) {
        // The endpoint is refusing us: stop the whole pass instead of
        // hammering; the rows keep whatever is already cached.
        logger.warn({ tweetId, status: response.status }, 'fxtwitter refused lookups; stopping this pass');
        break;
      }
      if (!response.ok) {
        logger.debug({ tweetId, status: response.status }, 'fxtwitter lookup failed; likes stay unknown');
        continue;
      }
      const count = parseFxLikes(await response.json().catch(() => null));
      if (count !== null) likes.set(tweetId, count);
    } catch (error) {
      logger.debug({ err: error, tweetId }, 'fxtwitter lookup errored; likes stay unknown');
    }
  }

  return likes;
}

export type TweetLikesFetcher = (tweetIds: string[]) => Promise<Map<string, number>>;
