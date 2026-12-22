import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { feedItems } from '../db/schema';
import type { SourceConfig } from '../db/schema';
import { createLogger } from '../logger';
import { fetcherConfig } from './config';
import { HttpFetchError } from './http';
import { ArcticShiftClient } from './reddit-arctic-shift';
import { redditBrowserProvider } from './reddit-browser';
import type { RedditBrowserProvider } from './reddit-browser';
import type { RedditMode } from './redditOauth';
import { rateLimitGate, RateLimitedError } from './rateLimit';
import type { RateLimitGate } from './rateLimit';
import { feedItemRepository } from './repositories';
import type { FeedItemRow } from './repositories';
import type { RefreshResult, SourceRefresher } from './types';

export type { RedditMode } from './redditOauth';

const logger = createLogger('reddit');
const TOP_MODES = ['top_day', 'top_week'] as const;

type StoredPost = Pick<FeedItemRow, 'externalId' | 'title' | 'body' | 'url' | 'score' | 'commentsCount' | 'publishedAt'>
  & { mode: string | null };

export interface RedditRefreshOptions {
  /** Which modes to fetch. Defaults to the staleness-aware selection below. */
  modes?: RedditMode[];
}

export class RedditSourceRefresher implements SourceRefresher {
  readonly sourceType = 'reddit' as const;

  constructor(
    private readonly browser: Pick<RedditBrowserProvider, 'listing'> | null =
      fetcherConfig.redditBrowserEnabled ? redditBrowserProvider : null,
    private readonly rateGate: Pick<RateLimitGate, 'schedule'> = rateLimitGate,
    private readonly items: Pick<typeof feedItemRepository, 'replaceForSource'> = feedItemRepository,
    private readonly archive = new ArcticShiftClient(rateGate),
  ) {}

  async refresh(source: SourceConfig, options: RedditRefreshOptions = {}): Promise<RefreshResult> {
    const { subreddit, sourceKey } = source;
    if (!subreddit) throw new Error(`Reddit source ${sourceKey} has no subreddit`);

    const requested = options.modes ?? (await this.staleAwareModes(source));
    const topModes = TOP_MODES.filter((mode) => requested.includes(mode));
    const limit = Math.max(1, Math.min(source.limit, 100));
    const stored = await db.select({
      externalId: feedItems.externalId,
      mode: feedItems.mode,
      title: feedItems.title,
      body: feedItems.body,
      url: feedItems.url,
      score: feedItems.score,
      commentsCount: feedItems.commentsCount,
      publishedAt: feedItems.publishedAt,
    }).from(feedItems).where(and(
      eq(feedItems.sourceConfigId, source.id), eq(feedItems.sourceType, 'reddit'), inArray(feedItems.mode, requested),
    ));

    // A blocked Reddit page must not prevent the separate archive request (or vice versa).
    const results = await Promise.allSettled([
      this.refreshTops(source, subreddit, limit, topModes, stored),
      requested.includes('new') ? this.refreshNew(source, subreddit, limit, stored) : 0,
    ]);
    const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason as unknown);
    if (errors.length > 0) {
      // Do not turn a defer or an HTTP block into an immediate worker retry.
      throw errors.find((error) => error instanceof RateLimitedError)
        ?? errors.find((error) => error instanceof HttpFetchError && (error.statusCode === 403 || error.statusCode === 429))
        ?? errors[0];
    }
    const count = results.reduce((sum, result) => sum + (result.status === 'fulfilled' ? result.value : 0), 0);
    if (count === 0) throw new Error(`Reddit source ${sourceKey} returned no items`);
    return { count };
  }

  private async refreshTops(
    source: SourceConfig, subreddit: string, limit: number, modes: Array<typeof TOP_MODES[number]>, stored: StoredPost[],
  ): Promise<number> {
    if (modes.length === 0) return 0;
    const browser = this.browser;
    if (!browser) throw new Error('Reddit top listings require an enabled browser');

    let count = 0;
    for (const mode of modes) {
      const period = mode === 'top_day' ? 'day' : 'week';
      const url = `https://www.reddit.com/r/${encodeURIComponent(subreddit)}/top/?t=${period}`;
      const posts = await this.rateGate.schedule(url, () => browser.listing(url, limit));
      if (posts.length === 0) continue;

      const history = new Map(stored.filter((row) => row.mode === mode).map((row) => [row.externalId, row]));
      const rows = posts.map((post, sortOrder): FeedItemRow => {
        const previous = history.get(post.externalId);
        return {
          ...post, sourceConfigId: source.id, sourceType: 'reddit', mode, sortOrder,
          body: post.body || previous?.body || null,
          score: post.score ?? previous?.score ?? 0,
          commentsCount: post.commentsCount ?? previous?.commentsCount ?? 0,
        };
      });
      await this.items.replaceForSource(rows, new Date());
      count += rows.length;
      logger.info({ sourceKey: source.sourceKey, mode, count: rows.length }, 'Reddit browser top saved');
    }
    return count;
  }

  private async refreshNew(source: SourceConfig, subreddit: string, limit: number, stored: StoredPost[]): Promise<number> {
    const posts = await this.archive.listing(subreddit, limit);
    const latest = posts[0]?.publishedAt;
    if (!latest) throw new Error(`Arctic Shift returned no new listing for ${source.sourceKey}`);

    const saved = stored.filter((row) => row.mode === 'new');
    const time = (row: Pick<FeedItemRow, 'publishedAt'>) => row.publishedAt?.getTime() ?? 0;
    if (saved.some((row) => time(row) > latest.getTime())) {
      logger.warn({ sourceKey: source.sourceKey, mode: 'new' }, 'Reddit Arctic Shift listing is behind the cache');
      return 0;
    }

    const merged = new Map(posts.map((row): [string, StoredPost] => [row.externalId, { ...row, mode: 'new' }]));
    for (const row of saved) merged.set(row.externalId, row);
    const rows = [...merged.values()].sort((a, b) => time(b) - time(a)).slice(0, limit)
      .map((row, sortOrder): FeedItemRow => ({
        ...row, sourceConfigId: source.id, sourceType: 'reddit', mode: 'new', sortOrder,
      }));
    await this.items.replaceForSource(rows, new Date());
    logger.info({ sourceKey: source.sourceKey, mode: 'new', count: rows.length }, 'Reddit Arctic Shift listing saved');
    return rows.length;
  }

  /** Read both tops independently when their stored listings age out. */
  private async staleAwareModes(source: SourceConfig): Promise<RedditMode[]> {
    if (!this.browser) return ['new'];

    const threshold = Date.now() - fetcherConfig.redditTopStaleMinutes * 60_000;
    const rows = await db
      .select({ mode: feedItems.mode, last: sql<Date | null>`max(${feedItems.lastSeenAt})`.as('last') })
      .from(feedItems)
      .where(and(eq(feedItems.sourceConfigId, source.id), inArray(feedItems.mode, TOP_MODES)))
      .groupBy(feedItems.mode);
    const lastSeenByMode = new Map(rows.map((row) => [row.mode, row.last]));
    const staleTops = TOP_MODES.filter((mode) => {
      const last = lastSeenByMode.get(mode);
      return !last || new Date(last).getTime() < threshold;
    });
    return ['new', ...staleTops];
  }
}

export const redditSourceRefresher = new RedditSourceRefresher();
