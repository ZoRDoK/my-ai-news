/** Optional Reddit thread and listing requests using the operator's own
 *  installed-client ID. Without one, callers can use the public feeds. */
import { fetcherConfig } from './config';
import { createLogger } from '../logger';

const logger = createLogger('reddit-oauth');

const TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';
const API_BASE = 'https://oauth.reddit.com';
const TOKEN_REFRESH_MARGIN_MS = 120_000;

/** Reddit (since 2026-10-21) answers 403 — HTML block page, retry-after: 0 —
 *  on /comments for app-only tokens while the SAME bearer keeps serving
 *  listing endpoints, so re-authentication does not help. Remember the block
 *  briefly and fail fast, so callers fall back without re-knocking a
 *  guaranteed-403 endpoint on every request. */
const COMMENTS_ENDPOINT_BLOCK_MS = 15 * 60_000;

export type RedditMode = 'new' | 'top_day' | 'top_week';

export interface ListingScores {
  score: number;
  commentsCount: number;
}

export interface RedditThreadComment {
  score: number | null;
  body: string;
  /** Present in authenticated browser reads; Atom does not carry this tree. */
  id?: string;
  author?: string;
  parentId?: string;
  depth?: number;
  order?: number;
}

export interface RedditThreadContent {
  title: string;
  selftext: string;
  url: string;
  comments: RedditThreadComment[];
}

interface Bearer {
  token: string;
  expiresAt: number;
  headers: Record<string, string>;
}

type ListingSort = 'new' | 'top';
type ListingTime = 'day' | 'week';

interface OAuthTokenPayload {
  access_token?: unknown;
  expires_in?: unknown;
}

interface ListingPayload {
  data?: {
    children?: Array<{ data?: Record<string, unknown> }>;
  };
}

function randomDeviceId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  return Array.from({ length: 20 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

export interface RedditOAuthCredentials {
  genericClientId?: string;
}

/** Share one token refresh between callers and re-authenticate on expiry. */
export class RedditOAuthClient {
  private readonly genericClientId: string | undefined;

  constructor(credentials: RedditOAuthCredentials = { genericClientId: fetcherConfig.redditGenericClientId }) {
    this.genericClientId = credentials.genericClientId?.trim() || undefined;
  }

  private cachedBearer: Bearer | null = null;
  private bearerInFlight: Promise<Bearer> | null = null;
  private commentsBlockedUntil = 0;

  async listingScores(subreddit: string, mode: RedditMode, limit: number): Promise<Map<string, ListingScores>> {
    const payload = await this.fetchListing(this.listingUrl(subreddit, mode, limit));
    return this.parseListingScores(payload);
  }

  /** Post + flattened comments of one thread for on-demand summaries. The
   *  comments listing is sorted by top server-side; we re-sort after
   *  flattening so nested replies compete with top-level ones by score. */
  async threadContent(postId: string): Promise<RedditThreadContent> {
    if (Date.now() < this.commentsBlockedUntil) {
      throw new Error('reddit OAuth comments endpoint recently returned 403; skipping re-knock');
    }

    const url = `${API_BASE}/comments/${encodeURIComponent(postId)}?limit=25&sort=top&raw_json=1`;
    try {
      const payload = await this.fetchListing(url);
      const listings = Array.isArray(payload) ? (payload as ListingPayload[]) : [];
      const thread = this.parseThreadPayload(payload);
      if (!thread.title || !Array.isArray(listings[1]?.data?.children)) {
        throw new Error('Reddit returned an invalid thread payload');
      }
      return thread;
    } catch (error) {
      if (error instanceof Error && /reddit OAuth listing 403\b/.test(error.message)) {
        this.commentsBlockedUntil = Date.now() + COMMENTS_ENDPOINT_BLOCK_MS;
      }
      throw error;
    }
  }

  /** Pure payload → thread mapper (unit-testable without network). The
   *  comments endpoint answers [postListing, commentsListing]. */
  parseThreadPayload(payload: unknown): RedditThreadContent {
    const listings = Array.isArray(payload) ? (payload as ListingPayload[]) : [];
    const post = listings[0]?.data?.children?.[0]?.data;
    const comments: RedditThreadComment[] = [];

    const walk = (children: Array<{ data?: Record<string, unknown> }> | undefined) => {
      for (const { data } of children ?? []) {
        if (!data) continue;
        const body = typeof data.body === 'string' ? data.body.trim() : '';
        if (body.length > 0 && !/^\[(deleted|removed)\]$/i.test(body)) {
          comments.push({ score: typeof data.score === 'number' ? data.score : null, body });
        }
        const replies = data.replies as { data?: { children?: Array<{ data?: Record<string, unknown> }> } } | undefined;
        walk(replies?.data?.children);
      }
    };
    walk(listings[1]?.data?.children);
    comments.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

    return {
      title: typeof post?.title === 'string' ? post.title : '',
      selftext: typeof post?.selftext === 'string' ? post.selftext : '',
      url: typeof post?.url === 'string' ? post.url : '',
      comments,
    };
  }

  /** Pure listing-payload → scores mapper (unit-testable without network). */
  parseListingScores(payload: unknown): Map<string, ListingScores> {
    const children = (payload as ListingPayload | null)?.data?.children ?? [];
    const scores = new Map<string, ListingScores>();

    for (const { data } of children) {
      const id = typeof data?.id === 'string' ? data.id : '';
      const fullname = typeof data?.name === 'string' ? data.name : id ? `t3_${id}` : '';
      if (!fullname) continue;

      const engagement = {
        score: typeof data?.score === 'number' ? data.score : 0,
        commentsCount: typeof data?.num_comments === 'number' ? data.num_comments : 0,
      };
      scores.set(fullname, engagement);
      // RSS currently emits a t3_ fullname, but accepting the bare listing ID
      // prevents silently losing enrichment if that format ever changes.
      if (id) scores.set(id, engagement);
    }

    return scores;
  }

  /** Invalidate the session after an upstream failure so the next call
   *  re-authenticates instead of retrying a possibly-poisoned token. */
  invalidateSession(): void {
    this.cachedBearer = null;
  }

  private listingUrl(subreddit: string, mode: RedditMode, limit: number): string {
    const sort: ListingSort = mode === 'new' ? 'new' : 'top';
    const time: ListingTime | undefined = mode === 'top_day' ? 'day' : mode === 'top_week' ? 'week' : undefined;

    const params = new URLSearchParams({
      limit: String(Math.max(1, Math.min(limit, 100))),
      raw_json: '1',
    });
    if (time) params.set('t', time);

    return `${API_BASE}/r/${encodeURIComponent(subreddit)}/${sort}.json?${params}`;
  }

  private async fetchListing(url: string, retryUnauthorized = true): Promise<unknown> {
    const bearer = await this.bearer();
    const response = await fetch(url, {
      headers: {
        ...bearer.headers,
        Accept: 'application/json',
        Authorization: `Bearer ${bearer.token}`,
      },
      signal: AbortSignal.timeout(fetcherConfig.redditOAuthTimeoutMs),
    });

    if (response.status === 401 && retryUnauthorized) {
      logger.debug('reddit OAuth listing returned 401; re-authenticating');
      this.invalidateSession();
      return this.fetchListing(url, false);
    }
    if (!response.ok) {
      throw new Error(`reddit OAuth listing ${response.status} at ${url}`);
    }
    return response.json();
  }

  private async bearer(): Promise<Bearer> {
    const cached = this.cachedBearer;
    if (this.isUsable(cached)) return cached;

    const inFlight = this.bearerInFlight;
    if (inFlight) return inFlight;

    // Single-flight: concurrent callers share one token request.
    this.bearerInFlight = this.acquireBearer();
    try {
      const bearer = await this.bearerInFlight;
      this.cachedBearer = bearer;
      return bearer;
    } finally {
      this.bearerInFlight = null;
    }
  }

  private isUsable(bearer: Bearer | null): bearer is Bearer {
    return bearer !== null && bearer.expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS;
  }

  private async acquireBearer(): Promise<Bearer> {
    const clientId = this.genericClientId;
    if (!clientId) throw new Error('reddit OAuth credentials are not configured');

    const deviceId = randomDeviceId();
    const userAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/137.0.0.0 Safari/537.36';
    const basic = Buffer.from(`${clientId}:`).toString('base64');
    const body = new URLSearchParams({
      grant_type: 'https://oauth.reddit.com/grants/installed_client',
      device_id: deviceId,
    });
    const { payload, response } = await this.requestJson(TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': userAgent,
      },
      body: body.toString(),
    });
    return buildBearer(
      payload,
      response,
      {
        Origin: 'https://www.reddit.com',
        'User-Agent': userAgent,
        'X-Reddit-Device-Id': deviceId,
      },
    );
  }

  private async requestJson(url: string, init: RequestInit): Promise<{ payload: unknown; response: Response }> {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(fetcherConfig.redditOAuthTimeoutMs) });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const message =
        payload && typeof payload === 'object' && 'error' in payload
          ? ` ${String((payload as { error: unknown }).error)}`
          : '';
      throw new Error(`reddit OAuth ${response.status} at ${url}${message}`);
    }
    return { payload, response };
  }
}

function buildBearer(payload: unknown, response: Response, baseHeaders: Record<string, string>): Bearer {
  const { access_token: token, expires_in: expiresIn } = (payload ?? {}) as OAuthTokenPayload;
  if (typeof token !== 'string' || typeof expiresIn !== 'number') {
    throw new Error('reddit OAuth returned no usable access token');
  }

  const headers = { ...baseHeaders };
  // Reddit binds the token to the loid/session cookies issued at grant time.
  const loid = response.headers.get('x-reddit-loid');
  const session = response.headers.get('x-reddit-session');
  if (loid) headers['x-reddit-loid'] = loid;
  if (session) headers['x-reddit-session'] = session;

  return { token, expiresAt: Date.now() + expiresIn * 1000, headers };
}

export const redditOAuthClient = new RedditOAuthClient();
