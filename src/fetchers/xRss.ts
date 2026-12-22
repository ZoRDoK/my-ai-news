import type { SourceConfig } from '../db/schema';
import { defaultHttpClient } from './http';
import { fetchTextViaCurl } from './curlTransport';
import { rateLimitGate, RateLimitedError } from './rateLimit';
import { feedItemRepository, FeedItemRow } from './repositories';
import { compactWhitespace, asArray } from './text';
import { parseRssXml } from './xml';
import { fetcherConfig } from './config';
import { xGuestTimeline, GuestTimelineFetcher, GuestTweet } from './xGuest';
import { fetchTweetLikes, type TweetLikesFetcher } from './xMetrics';
import { fetchProfileTweets, type ProfileTweet } from './xProfile';
import { createLogger } from '../logger';
import type { RefreshResult, SourceRefresher } from './types';

const logger = createLogger('x-rss');

interface RssItem {
  title?: string;
  link?: string;
  guid?: string | { '#text'?: string };
  pubDate?: string;
  description?: string;
}

interface RssDocument {
  rss?: {
    channel?: {
      item?: RssItem | RssItem[];
    };
  };
}

interface RssCandidate {
  url: string;
  userAgents: string[];
}

// rss.xcancel.com runs a custom anti-abuse layer on top of nitter: *reader
// whitelist*. Unknown/deprioritised readers get a 200 stub body ("RSS reader
// not yet whitelisted!", ~1.5 KB) — the whitelisting state is tracked PER
// READER USER AGENT, not per IP. Probe 2026-08-25 (~6s gaps): FreshRSS,
// Inoreader and Tiny Tiny RSS returned the full feed, while Feedly, Miniflux
// and NewsBlur got stubbed — three consecutive stubs followed by a success,
// which a global IP flag cannot explain. The whitelisting status of a given
// UA flips over time (Feedly used to be whitelisted), so the winning
// strategy is per-UA rotation: keep a ranked reader-UA pool, remember the
// last UA that worked, and on a stub try the next UA instead of giving up.
// A host-wide block is reported only after the WHOLE pool fails.
const XCANCEL_RSS_HOST = 'rss.xcancel.com';
const VERN_HOST = 'nitter.vern.cc';
/** Current primary mirror (default X_*_RSS_URL): the only public instance that
 *  served every tracked account on 2026-09-30. */
const SHITTER_HOST = 'shitter.thepixora.com';
/** A per-user RSS feed can return an empty 200 while the same mirror's
 *  /search route works, so try both. */
const JAYDENHA_HOST = 'nitter.jaydenha.uk';
const SEARCH_RSS_URL = `https://${XCANCEL_RSS_HOST}/search/rss`;

/** Reader-UA pool hosts (nittercompat instances accepted by the pool). */
const READER_UA_HOSTS = new Set([XCANCEL_RSS_HOST, VERN_HOST]);

/** Reader-UA pool for rss.xcancel.com. Roughly whitelisted-majority by the
 *  2026-08-25 probe; order is rotated at runtime around `lastSuccessfulUa`. */
const READER_USER_AGENTS = [
  'FreshRSS/1.24 (Linux; https://freshrss.org)',
  'Inoreader; 1 subscriber (http://inoreader.com)',
  'Tiny Tiny RSS/22.2 (http://tt-rss.org/)',
  'Feedly/1.0 (+https://feedly.com)',
  'Miniflux/2.2.4 (https://miniflux.app)',
  'NewsBlur/7.5.2 (Mac OS X; https://newsblur.com)',
];

/** Consecutive stubs tolerated on ONE path bucket before jumping to the next
 *  candidate. xcancel's anti-abuse flags sit on per-(username_path, reader-UA)
 *  buckets, and we have a second bucket (the /search route) for the same
 *  account — so after 2 stubs, jumping paths beats draining the UA pool
 *  further. (2026-08-26: after search became a candidate, full sweeps of one
 *  flagged path turned into wasted knocks.) */
const MAX_CONSECUTIVE_STUBS = 2;

/** A listing whose newest item lags the newest STORED item by more than this
 *  is a stale cache, not a quiet or trimmed account: skip it instead of
 *  letting it wipe fresher rows (2026-09-13 incident: the guest GraphQL
 *  endpoint served a months-old @opencode timeline every cycle and its
 *  "success" silenced the fresh RSS fallback). */
const STALE_TOLERANCE_MS = 7 * 24 * 60 * 60 * 1000;

/** fxtwitter lookups need the numeric status id; guid/URL ids are skipped. */
const NUMERIC_STATUS_ID = /^[0-9]+$/;

type PageFetcher = (url: string, options?: { headers?: Record<string, string> }) => Promise<string>;
type MirrorFailure = string | { detail: string; url: string; opensAt: number };

function candidateFailure(url: string, error: unknown): MirrorFailure {
  const detail = `${url}: ${error instanceof Error ? error.message : String(error)}`;
  if (error instanceof RateLimitedError) {
    return { detail, url: error.url, opensAt: Date.now() + error.remainingMs };
  }
  return detail;
}

function failedMirrors(message: string, failures: MirrorFailure[]): Error {
  const deferred = failures.filter((failure) => typeof failure !== 'string');
  if (deferred.length > 0 && deferred.length === failures.length) {
    const earliest = deferred.reduce((first, next) => first.opensAt <= next.opensAt ? first : next);
    return new RateLimitedError(earliest.url, Math.max(0, earliest.opensAt - Date.now()));
  }

  const details = failures.map((failure) => typeof failure === 'string' ? failure : failure.detail);
  return new Error(`${message}: ${details.join('; ')}`);
}

/** ISO string of the newest parseable pubDate among rows, for messages. */
function describeRowNewest(rows: FeedItemRow[]): string {
  const newest = newestRowMs(rows);
  return newest === null ? 'no dates' : new Date(newest).toISOString();
}

function newestRowMs(rows: FeedItemRow[]): number | null {
  let max: number | null = null;
  for (const row of rows) {
    const ts = row.publishedAt?.getTime();
    if (ts !== undefined && !Number.isNaN(ts) && (max === null || ts > max)) max = ts;
  }
  return max;
}

/** Same for raw RSS items (mirror-layer stale messages). */
function describeNewest(items: RssItem[]): string {
  const newest = newestPubMs(items);
  return newest === null ? 'no dates' : new Date(newest).toISOString();
}

/** Newest pubDate among items; null when no item carries a parseable date. */
function newestPubMs(items: RssItem[]): number | null {
  let max: number | null = null;
  for (const item of items) {
    if (!item.pubDate) continue;
    const ts = Date.parse(item.pubDate);
    if (!Number.isNaN(ts) && (max === null || ts > max)) max = ts;
  }
  return max;
}

/** Hosts that gate on the TLS client fingerprint: Node's JA3 gets ~1 success
 *  per ~2 min there, curl's passes. Routed to the system curl binary. */
const CURL_TRANSPORT_HOSTS = new Set([XCANCEL_RSS_HOST, VERN_HOST]);

/** curl for fingerprint-gated mirror hosts, the Node client for everything
 *  else (redirect handling, timeouts and UA rotation stay in HttpClient). */
function mirrorPageFetcher(url: string, options?: { headers?: Record<string, string> }): Promise<string> {
  const host = (() => { try { return new URL(url).host; } catch { return ''; } })();
  if (CURL_TRANSPORT_HOSTS.has(host)) return fetchTextViaCurl(url, options?.headers ?? {});
  return defaultHttpClient.fetchText(url, options);
}

/** Fetches an X timeline across independent RSS mirrors, with reader-UA
 *  rotation for legacy gated hosts and per-host request pacing. */
export class XFeedMirrors {
  /** Sticky winner: the last reader UA that returned a real feed, tried first
   *  on the next pass (whitelisting flips, but slowly). */
  private lastSuccessfulUa: string | null = null;

  /** Host-level circuit breaker: after several fully-failed passes the
   *  mirror is in a host-wide storm (everything stubs/timeouts) and every
   *  full sweep only feeds the flag. In probe mode each pass costs at most
   *  one request per bucket until the first success re-closes the circuit.
   *  Shared across channels via the singleton XRssSourceRefresher on purpose:
   *  the storm is host-wide, not channel-wide. */
  private consecutiveFullFailures = 0;
  private static readonly BREAKER_OPENS_AFTER = 2;

  constructor(
    private readonly fetchPage: PageFetcher = mirrorPageFetcher,
  ) {}

  /** Live mirrors precede legacy fallbacks: xcancel is suspended (451),
   *  vern has an expired certificate (2026-09-14), kareem is down (502 since
   *  2026-09-30). Keep them last for recovery. The jaydenha /search route
   *  covers accounts whose per-user RSS cache on that instance returns an
   *  empty 200. */
  candidatesFor(sourceUrl: string, username: string): RssCandidate[] {
    const urls = [
      sourceUrl,
      `https://${SHITTER_HOST}/${username}/rss`,
      `https://${JAYDENHA_HOST}/${username}/rss`,
      `https://${JAYDENHA_HOST}/search/rss?q=from%3A${username}%20exclude%3Areplies`,
      `${SEARCH_RSS_URL}?q=from%3A${username}%20exclude%3Areplies`,
      `https://${XCANCEL_RSS_HOST}/${username}/rss`,
      `https://${VERN_HOST}/${username}/rss`,
    ].filter((url, index, all) => all.indexOf(url) === index);

    return urls.map((url) => ({
      url,
      userAgents: READER_UA_HOSTS.has(new URL(url).host) ? READER_USER_AGENTS : [],
    }));
  }

  isReaderWhitelistStub(xml: string): boolean {
    return xml.toLowerCase().includes('not yet whitelisted');
  }

  looksLikeRss(xml: string): boolean {
    return xml.includes('<rss') || xml.includes('<feed');
  }

  private get breakerOpen(): boolean {
    return this.consecutiveFullFailures >= XFeedMirrors.BREAKER_OPENS_AFTER;
  }

  /** Dispatch point: full UA/bucket sweep in normal mode, cheap probes while
   *  the storm breaker is open. `floor` is the newest stored item date: any
   *  candidate clearly older than it is a stale cache and is skipped. */
  async fetchItems(sourceUrl: string, username: string, floor: Date | null = null): Promise<RssItem[]> {
    try {
      const items = this.breakerOpen
        ? await this.probeItems(sourceUrl, username, floor)
        : await this.sweepItems(sourceUrl, username, floor);
      this.consecutiveFullFailures = 0;
      return items;
    } catch (error) {
      if (!(error instanceof RateLimitedError)) this.consecutiveFullFailures += 1;
      throw error;
    }
  }

  /** Probe the same candidates as a full sweep, once each. A configured
   *  replacement mirror must remain reachable even while the breaker is open. */
  private async probeItems(sourceUrl: string, username: string, floor: Date | null): Promise<RssItem[]> {
    const failures: MirrorFailure[] = [];

    for (const candidate of this.candidatesFor(sourceUrl, username)) {
      const url = candidate.url;
      const userAgent = candidate.userAgents.length > 0 ? this.orderUserAgents()[0] : undefined;

      try {
        const xml = await this.fetchCandidate(url, userAgent);

        if (this.isReaderWhitelistStub(xml)) {
          failures.push(this.describeStubFailure(url, userAgent, xml));
          continue;
        }
        if (!this.looksLikeRss(xml)) {
          failures.push(`${url}: response is not RSS`);
          continue;
        }

        const items = asArray((parseRssXml(xml) as RssDocument).rss?.channel?.item);
        if (items.length === 0) {
          failures.push(`${url}: no items`);
          continue;
        }
        if (this.stalerThanFloor(items, floor)) {
          failures.push(`${url}: stale feed (${describeNewest(items)} vs floor ${floor?.toISOString()})`);
          continue;
        }
        if (userAgent) this.lastSuccessfulUa = userAgent;
        logger.info(`storm probe recovered ${url} via ${userAgent ?? 'browser-pool UA'}`);
        return items;
      } catch (error) {
        failures.push(candidateFailure(url, error));
      }
    }

    throw failedMirrors('X RSS storm probe failed (breaker open)', failures);
  }

  /** First candidate returning a parseable, non-empty RSS document wins.
   *  Every failure is collected so the final error explains the whole chain.
   *
   *  A whitelist-stub sweep is NOT reported into the gate as a host block:
   *  whitelisting flips per reader-UA/username, so one channel's stub chain
   *  says nothing about the other channels' chances. Host-wide escalation
   *  here previously poisoned healthy channels with phantom ban windows and
   *  8-hour backoffs (2026-08-26 incident). The gate's 10s pacing keeps the
   *  mirror civil; repeated full-sweep failure is priced by the worker's own
   *  backoff instead. */
  private async sweepItems(sourceUrl: string, username: string, floor: Date | null): Promise<RssItem[]> {
    const failures: MirrorFailure[] = [];

    for (const candidate of this.candidatesFor(sourceUrl, username)) {
      const attemptedUserAgents =
        candidate.userAgents.length > 0 ? this.orderUserAgents() : [undefined];
      let consecutiveStubs = 0;

      for (const userAgent of attemptedUserAgents) {
        try {
          const xml = await this.fetchCandidate(candidate.url, userAgent);

          if (this.isReaderWhitelistStub(xml)) {
            consecutiveStubs += 1;
            failures.push(this.describeStubFailure(candidate.url, userAgent, xml));
            // The stub is a per-UA signal: another reader UA may still pass.
            // Rotate, but cap the sweep so a true instance-wide flag does not
            // get fed dozens of extra requests.
            if (consecutiveStubs >= MAX_CONSECUTIVE_STUBS) break;
            continue;
          }
          consecutiveStubs = 0;

          if (!this.looksLikeRss(xml)) {
            failures.push(`${candidate.url}: response is not RSS`);
            continue;
          }

          const items = asArray((parseRssXml(xml) as RssDocument).rss?.channel?.item);
          if (items.length === 0) {
            failures.push(`${candidate.url}: no items`);
            continue;
          }
          if (this.stalerThanFloor(items, floor)) {
            // Content-level staleness is per-URL, not per reader UA: no point
            // re-knocking the same cache with the rest of the pool.
            failures.push(`${candidate.url}: stale feed (${describeNewest(items)} vs floor ${floor?.toISOString()})`);
            break;
          }
          if (userAgent) this.lastSuccessfulUa = userAgent;
          logger.info(`${candidate.url} OK via ${userAgent ?? 'browser-pool UA'} (${items.length} items)`);
          return items;
        } catch (error) {
          consecutiveStubs = 0;
          failures.push(candidateFailure(candidate.url, error));
        }
      }
    }

    throw failedMirrors('X RSS candidates all failed', failures);
  }

  /** Last known-good UA first, then the rest of the pool unchanged. */
  private orderUserAgents(): string[] {
    if (!this.lastSuccessfulUa) return [...READER_USER_AGENTS];
    return [this.lastSuccessfulUa, ...READER_USER_AGENTS.filter((ua) => ua !== this.lastSuccessfulUa)];
  }

  private async fetchCandidate(url: string, userAgent: string | undefined): Promise<string> {
    const headers = {
      accept: 'application/rss+xml, application/xml, text/xml',
      ...(userAgent ? { 'user-agent': userAgent } : {}),
    };
    return rateLimitGate.schedule(url, () => this.fetchPage(url, { headers }));
  }

  private stalerThanFloor(items: RssItem[], floor: Date | null): boolean {
    if (!floor) return false;
    const newest = newestPubMs(items);
    return newest === null || newest < floor.getTime() - STALE_TOLERANCE_MS;
  }

  private describeStubFailure(url: string, userAgent: string | undefined, xml: string): string {
    const excerpt = xml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 100);
    return `${url} [${userAgent ?? 'default'}]: reader UA not whitelisted :: ${excerpt}`;
  }
}

/** Fetches an X timeline and stores it without regressing stored freshness.
 *  Each RSS candidate owns its host cooldown; one cannot block the others. */
export class XRssSourceRefresher implements SourceRefresher {
  readonly sourceType = 'x_rss' as const;

  private readonly mirrors: XFeedMirrors;
  private readonly guestTimeline: GuestTimelineFetcher;

  /** Accounts whose guest timeline came back months-old (x.com serves a
   *  frozen snapshot for some handles — @opencode since 2026-09). Resetting
   *  the cached rest_id did not help for weeks, so probe them only once per
   *  process and let the mirror chain serve them afterwards. */
  private readonly staleGuestUsers = new Set<string>();

  constructor(
    mirrors: XFeedMirrors = new XFeedMirrors(),
    private readonly feedItems: typeof feedItemRepository = feedItemRepository,
    guestTimeline: GuestTimelineFetcher = xGuestTimeline,
    private readonly likesLookup: TweetLikesFetcher = fetchTweetLikes,
    private readonly profileTweets: (username: string, limit: number) => Promise<ProfileTweet[]> = fetchProfileTweets,
  ) {
    this.mirrors = mirrors;
    this.guestTimeline = guestTimeline;
  }

  /** Отрендеренная страница профиля первым (agent-browser по умолчанию,
   *  camofox через X_BROWSER=camofox; свежие твиты + лайки из одного ответа
   *  — без логина, без guest-токена, иммунно к банам зеркал 2026-10);
   *  затем guest-скрапер; цепочка RSS-зеркал последней. Каждый путь ведёт в
   *  одну и ту же проверку пола, так что устаревший рендер никогда не
   *  откатывает сохранённые строки. */
  async refresh(source: SourceConfig): Promise<RefreshResult> {
    const username = this.usernameFrom(source.url);
    const floor = await this.feedItems.newestPublishedAt(source.id);

    let rows: FeedItemRow[] = [];
    if (fetcherConfig.xProfileEnabled) {
      try {
        const tweets = await this.profileTweets(username, Math.max(1, source.limit));
        const profileRows = this.tweetsToRows(source, tweets);
        if (profileRows.length > 0 && !this.regressesFloor(profileRows, floor)) {
          logger.info(username + ': ' + profileRows.length + ' tweets via rendered profile page');
          rows = profileRows;
        }
      } catch (error) {
        logger.warn({ err: error, username }, 'camofox profile failed; trying guest timeline');
      }
    }

    if (rows.length === 0 && !this.staleGuestUsers.has(username)) {
      try {
        const tweets = await this.guestTimeline(username, source.limit);
        const guestRows = this.tweetsToRows(source, tweets);
        if (guestRows.length > 0) {
          if (this.regressesFloor(guestRows, floor)) {
            // Months-old snapshot from the guest endpoint (per-user GraphQL
            // cache): remember the account and let the mirror chain decide.
            this.staleGuestUsers.add(username);
            logger.warn(
              { username, storedNewest: floor!.toISOString() },
              `guest timeline staler than stored data (${describeRowNewest(guestRows)}) — using RSS mirrors`,
            );
          } else {
            logger.info(`${username}: ${guestRows.length} tweets`);
            rows = guestRows;
          }
        }
      } catch (error) {
        if (error instanceof RateLimitedError) {
          // The gate refused: another channel drew a 429 and the api.x.com
          // bucket is cooling down. Expected queueing, not a guest failure.
          logger.debug(
            { username, remainingMs: error.remainingMs },
            'guest timeline rate-limited; using RSS mirrors',
          );
        } else {
          logger.warn({ err: error, username }, 'guest timeline failed; falling back to RSS mirrors');
        }
      }
    }

    if (rows.length === 0) {
      const rssItems = await this.mirrors.fetchItems(source.url, username, floor);
      rows = this.toRows(source, rssItems, username);
      // Belt over the per-candidate floor: never replace stored rows with a
      // listing that predates them.
      if (this.regressesFloor(rows, floor)) {
        throw new Error(`X RSS for ${username}: listing is staler than stored data (${describeRowNewest(rows)} vs stored ${floor!.toISOString()}) — keeping stored items`);
      }
    }

    rows = await this.enrichLikes(source.id, rows);
    await this.feedItems.replaceForSource(rows, new Date());
    return { count: rows.length };
  }

  /** Mirror listings carry no engagement and the guest timeline is frozen for
   *  some handles (2026-10): fill missing like counts from the previous pass
   *  (cached in feed_items.score) or, for ids never seen, the fxtwitter
   *  endpoint the click-time engagement card already uses. Runs in the
   *  scheduled refresh only — the render path fetches nothing — and a count
   *  that stays unknown keeps score null, never 0. */
  private async enrichLikes(sourceConfigId: number, rows: FeedItemRow[]): Promise<FeedItemRow[]> {
    const withoutLikes = rows.filter((row) => row.score === null && NUMERIC_STATUS_ID.test(row.externalId));
    if (withoutLikes.length === 0) return rows;

    const cached = await this.feedItems.knownScores(sourceConfigId);
    const uncachedIds = [...new Set(withoutLikes.filter((row) => !cached.has(row.externalId)).map((row) => row.externalId))];
    const fetched = uncachedIds.length > 0 ? await this.likesLookup(uncachedIds) : new Map<string, number>();

    return rows.map((row) => {
      if (row.score !== null) return row;
      const likes = cached.get(row.externalId) ?? fetched.get(row.externalId);
      return likes === undefined ? row : { ...row, score: likes };
    });
  }

  /** True when a listing must not be persisted over stored rows: its newest
   *  item is undatable or clearly behind the stored newest item. */
  private regressesFloor(rows: FeedItemRow[], floor: Date | null): boolean {
    if (!floor) return false;
    const newest = newestRowMs(rows);
    return newest === null || newest < floor.getTime() - STALE_TOLERANCE_MS;
  }

  /** Mirror URLs are normalised back to canonical x.com status links. */
  normalizeStatusUrl(url: string, username: string): string {
    const statusId = url.match(/\/status\/(\d+)/)?.[1];
    if (statusId) return `https://x.com/${username}/status/${statusId}`;
    return url
      .replace(`https://nitter.net/${username}`, `https://x.com/${username}`)
      .replace(`https://xcancel.com/${username}`, `https://x.com/${username}`)
      .replace(`https://${VERN_HOST}/${username}`, `https://x.com/${username}`);
  }

  /** Status id when present; guid or raw URL otherwise. */
  statusExternalId(item: RssItem, url: string): string {
    const statusId = url.match(/\/status\/(\d+)/)?.[1];
    if (statusId) return statusId;
    if (typeof item.guid === 'string') return item.guid;
    if (item.guid?.['#text']) return item.guid['#text'];
    return url;
  }

  private usernameFrom(sourceUrl: string): string {
    return sourceUrl.match(/^https?:\/\/[^/]+\/([^/]+)/)?.[1] ?? 'unknown';
  }

  /** Guest/camofox tweets → feed rows (ProfileTweet структурно совпадает с
   *  GuestTweet). Titles use the first line of the tweet text, keeping the
   *  existing «RT …» prefix convention the dashboard filters on. */
  private tweetsToRows(source: SourceConfig, tweets: Array<Pick<GuestTweet, 'id' | 'text' | 'url' | 'publishedAt' | 'likes'>>): FeedItemRow[] {
    const limit = Math.max(1, source.limit);
    return [...tweets]
      .sort((a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0))
      .slice(0, limit)
      .map((tweet, index) => ({
        sourceConfigId: source.id,
        externalId: tweet.id,
        sourceType: 'x_rss' as const,
        mode: '',
        title: compactWhitespace(tweet.text.split('\n')[0] || tweet.url),
        body: compactWhitespace(tweet.text) || null,
        url: tweet.url,
        // Likes ride along in the guest listing payload itself. RSS mirrors
        // carry no metrics, so rows built from them keep score null (unknown,
        // not zero).
        score: tweet.likes,
        commentsCount: null,
        sortOrder: index,
        publishedAt: tweet.publishedAt,
      }));
  }

  private toRows(source: SourceConfig, items: RssItem[], username: string): FeedItemRow[] {
    const limit = Math.max(1, source.limit);
    const rows = items.slice(0, limit).map((item, index) => {
      const mirrorUrl = item.link ?? (typeof item.guid === 'string' ? item.guid : item.guid?.['#text']) ?? source.url;
      const url = this.normalizeStatusUrl(mirrorUrl, username);

      return {
        sourceConfigId: source.id,
        externalId: this.statusExternalId(item, url),
        sourceType: 'x_rss' as const,
        mode: '',
        title: compactWhitespace(item.title ?? item.description ?? url),
        body: item.description ? compactWhitespace(item.description) : null,
        url,
        // Mirror RSS exposes no engagement: score stays unknown (null), not 0.
        score: null,
        commentsCount: null,
        sortOrder: index,
        publishedAt: item.pubDate ? new Date(item.pubDate) : null,
      };
    });

    if (rows.length === 0) {
      throw new Error('X RSS returned no items');
    }
    return rows;
  }
}

export const xRssSourceRefresher = new XRssSourceRefresher();
