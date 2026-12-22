import { fetcherConfig } from './config';
import { HttpFetchError } from './http';
import { rateLimitGate } from './rateLimit';
import type { RateLimitGate } from './rateLimit';
import type { RedditBrowserPost } from './reddit-browser';

const SEARCH_URL = 'https://arctic-shift.photon-reddit.com/api/posts/search';
const INT32_MAX = 2_147_483_647;

type ArchivePost = Omit<RedditBrowserPost, 'body'> & { body: string | null };

function integer(value: unknown, min: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= INT32_MAX ? value : null;
}

function parsePost(raw: unknown, subreddit: string, now: number): ArchivePost | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.subreddit !== 'string' || row.subreddit.toLowerCase() !== subreddit.toLowerCase()) return null;
  if (typeof row.id !== 'string' || !/^[a-z0-9]+$/.test(row.id)) return null;
  if (typeof row.title !== 'string' || !row.title.trim()) return null;
  if (typeof row.created_utc !== 'number' || !Number.isFinite(row.created_utc)) return null;

  const publishedAt = new Date(row.created_utc * 1000);
  if (!(publishedAt.getTime() > 0 && publishedAt.getTime() <= now)) return null;
  const text = typeof row.selftext === 'string' ? row.selftext.trim() : '';
  const isRemoved = row.removed_by_category || row.removed_by || row.is_removed || row.is_deleted;

  return {
    externalId: `t3_${row.id}`,
    title: row.title.trim(),
    body: !isRemoved && text && !/^\[(deleted|removed)\]$/i.test(text) ? text : null,
    url: `https://www.reddit.com/r/${encodeURIComponent(subreddit)}/comments/${row.id}/`,
    publishedAt,
    score: integer(row.score, -INT32_MAX - 1),
    commentsCount: integer(row.num_comments, 0),
  };
}

export class ArcticShiftClient {
  constructor(
    private readonly gate: Pick<RateLimitGate, 'schedule'> = rateLimitGate,
    private readonly request: typeof fetch = fetch,
  ) {}

  async listing(subreddit: string, limit: number): Promise<ArchivePost[]> {
    const url = new URL(SEARCH_URL);
    url.search = new URLSearchParams({ subreddit, limit: String(limit), sort: 'desc' }).toString();

    return this.gate.schedule(SEARCH_URL, async () => {
      const response = await this.request(url, {
        signal: AbortSignal.timeout(fetcherConfig.fetchTimeoutMs),
        redirect: 'manual',
      });
      if (!response.ok) throw new HttpFetchError(SEARCH_URL, response.status, response.headers);

      const payload: unknown = await response.json();
      if (!payload || typeof payload !== 'object' || !('data' in payload) || !Array.isArray(payload.data)) {
        throw new Error('Invalid Arctic Shift listing');
      }

      const now = Date.now();
      const posts = new Map<string, ArchivePost>();
      for (const row of payload.data) {
        const post = parsePost(row, subreddit, now);
        if (post && !posts.has(post.externalId)) posts.set(post.externalId, post);
      }
      return [...posts.values()].sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime()).slice(0, limit);
    });
  }
}
