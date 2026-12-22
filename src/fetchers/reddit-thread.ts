/** Reddit comments for summaries: opt-in authenticated headless session,
 *  then OAuth → anonymous Atom with shared pacing/retries → the last real copy.
 *  Browser authentication is provisioned separately, never during a summary. */

import { load } from 'cheerio';
import { createLogger } from '../logger';
import { fetcherConfig } from './config';
import { defaultHttpClient, HttpClient } from './http';
import { rateLimitGate } from './rateLimit';
import type { RateLimitGate } from './rateLimit';
import { redditOAuthClient } from './redditOauth';
import { redditBrowserProvider } from './reddit-browser';
import type { RedditBrowserProvider } from './reddit-browser';
import type { RedditThreadContent } from './redditOauth';
import { redditThreadCache } from './reddit-thread-cache';
import type { RedditThreadCache } from './reddit-thread-cache';
import { asArray } from './text';
import { parseRssXml } from './xml';
import { HttpFetchError } from './http';

const logger = createLogger('reddit-thread');

/** Comments requested from the feed; the summary keeps the top 15. */
const THREAD_COMMENT_LIMIT = 25;
/** Statuses worth another attempt on the same host. 403/404 are a route or
 *  host block: retrying re-knocks a guaranteed answer, so the chain moves on. */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
]);

interface RssEntry {
  id?: string;
  title?: string;
  author?: { name?: string };
  content?: string | { '#text'?: string };
  link?: { '@_href'?: string };
}

/** Pure Atom thread parser: the t3_ entry is the post, every t1_ entry is a
 *  comment. The feed carries no scores, so comments keep the server order. */
export class RedditThreadRssParser {
  parse(xml: string, postId: string): RedditThreadContent {
    const payload = parseRssXml(xml) as { feed?: { entry?: RssEntry | RssEntry[] } };
    const entries = asArray(payload.feed?.entry);
    const post = entries.find((entry) => entry.id === `t3_${postId}`);
    if (!post?.title) throw new Error('Reddit Atom feed returned no matching thread');

    const comments = entries
      .filter((entry) => entry.id?.startsWith('t1_'))
      .map((entry) => ({ score: null, body: this.commentBody(entry) }))
      .filter((comment) => comment.body.length > 0 && !/^\[(deleted|removed)\]$/i.test(comment.body));

    return {
      title: post.title,
      selftext: this.body(post),
      url: post.link?.['@_href'] ?? '',
      comments,
    };
  }

  private commentBody(entry: RssEntry): string {
    const body = this.body(entry);
    if (!body) throw new Error('Reddit Atom comment has no body');

    // The feed names the author only in <author>; keeping it lets the summary
    // attribute opinions instead of listing anonymous fragments.
    const author = entry.author?.name?.replace(/^\/u\//, '');

    return author ? `u/${author}: ${body}` : body;
  }

  private body(entry: RssEntry): string {
    const html = typeof entry.content === 'string' ? entry.content : entry.content?.['#text'] ?? '';

    return load(html)('.md').text().trim();
  }
}

/** Browser (when enabled) → OAuth → Atom → cached thread; all fallbacks stay intact. */
export class RedditThreadFetcher {
  private readonly parser = new RedditThreadRssParser();

  constructor(
    private readonly oauth: Pick<typeof redditOAuthClient, 'threadContent'> = redditOAuthClient,
    private readonly http: Pick<HttpClient, 'fetchTextWithHeaders'> = defaultHttpClient,
    private readonly gate: Pick<RateLimitGate, 'schedule' | 'reportWindow'> = rateLimitGate,
    private readonly cache: RedditThreadCache = redditThreadCache,
    private readonly hosts: readonly string[] = fetcherConfig.redditThreadHosts,
    private readonly browser: Pick<RedditBrowserProvider, 'threadContent'> | null =
      fetcherConfig.redditBrowserEnabled ? redditBrowserProvider : null,
  ) {}

  /** Throws only when the live sources and the cache all failed — the caller
   *  then reports "comments unavailable" instead of inventing any. */
  async fetch(postId: string): Promise<RedditThreadContent> {
    try {
      const thread = await this.loadLive(postId);

      await this.cache.save(postId, thread);

      return thread;
    } catch (error) {
      const cached = await this.cache.load(postId);
      if (!cached) throw error;

      logger.warn(
        { err: error, postId, commentsCount: cached.comments.length },
        'Reddit thread live load failed; reusing the cached thread',
      );

      return cached;
    }
  }

  private async loadLive(postId: string): Promise<RedditThreadContent> {
    if (this.browser) {
      try {
        return await this.browser.threadContent(postId);
      } catch (error) {
        logger.warn({ err: error, postId }, 'Reddit browser unavailable; falling back to OAuth/Atom');
      }
    }
    try {
      return await this.oauth.threadContent(postId);
    } catch (error) {
      logger.debug({ err: error, postId }, 'Reddit OAuth thread unavailable; using the anonymous Atom feed');
    }

    return this.loadFromFeed(postId);
  }

  private async loadFromFeed(postId: string): Promise<RedditThreadContent> {
    const deadline = Date.now() + fetcherConfig.redditThreadDeadlineMs;
    let lastError: unknown = null;

    for (const host of this.hosts) {
      for (let attempt = 1; attempt <= fetcherConfig.redditThreadAttempts; attempt += 1) {
        try {
          return await this.loadHost(host, postId);
        } catch (error) {
          lastError = error;
          const willRetry = isRetryable(error) && Date.now() < deadline;

          logger.warn({ err: error, host, postId, attempt, willRetry }, 'Reddit thread fetch failed');
          if (!willRetry) break;
        }
      }
    }

    throw lastError ?? new Error(`Reddit thread ${postId} is unavailable`);
  }

  /** One feed request. Retries need no sleep of their own: the shared gate paces
   *  the next attempt and honours the server's own reset window. */
  private async loadHost(host: string, postId: string): Promise<RedditThreadContent> {
    const url = `https://${host}/comments/${encodeURIComponent(postId)}/.rss?sort=top&limit=${THREAD_COMMENT_LIMIT}`;
    const options = { headers: { accept: 'application/atom+xml, application/xml, text/xml' } };

    const { body, headers } = await this.gate.schedule(url, () => this.http.fetchTextWithHeaders(url, options));

    const remaining = Number.parseFloat(headers.get('x-ratelimit-remaining') ?? '99');
    const resetSec = Number.parseFloat(headers.get('x-ratelimit-reset') ?? '0');
    if (remaining < 1 && resetSec > 0) {
      // The request succeeded but spent the window; hold the next one back.
      await this.gate.reportWindow(url, Math.min(90_000, (resetSec + 1) * 1000));
    }

    const thread = this.parser.parse(body, postId);
    logger.info({ postId, host, commentsCount: thread.comments.length }, 'Reddit thread loaded via the Atom feed');

    return thread;
  }
}

function isRetryable(error: unknown): boolean {
  if (error instanceof HttpFetchError) return RETRYABLE_STATUSES.has(error.statusCode);

  const code = (error as NodeJS.ErrnoException | null)?.code ?? '';
  if (TRANSIENT_CODES.has(code)) return true;

  return /timed out|socket hang up|network/i.test(error instanceof Error ? error.message : '');
}

export const redditThreadFetcher = new RedditThreadFetcher();
