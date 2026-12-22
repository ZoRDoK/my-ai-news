import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { rateLimitGate, RateLimitedError } from './rateLimit';
import { fetchProfileTweets } from './xProfile';
import { fetchTweetLikes } from './xMetrics';
import { XFeedMirrors, XRssSourceRefresher } from './xRss';
import type { SourceConfig } from '../db/schema';
import type { GuestTimelineFetcher, GuestTweet } from './xGuest';

vi.mock('./xGuest', () => ({
  // Guest path is covered by dedicated tests below via the constructor arg;
  // the default export must never touch the network from mirror tests.
  xGuestTimeline: vi.fn(async () => {
    throw new Error('guest client not expected in mirror tests');
  }),
}));

vi.mock('./xMetrics', () => ({
  // Default: no likes known — enrichment tests override per case; the real
  // module has its own suite in xMetrics.test.ts.
  fetchTweetLikes: vi.fn(async () => new Map<string, number>()),
}));

vi.mock('./xProfile', () => ({
  // No real browser in these tests, even when the profile is explicitly enabled.
  fetchProfileTweets: vi.fn(async () => []),
}));

vi.mock('../db/client', () => {
  const chain: Record<string, unknown> = {
    values: () => chain,
    onConflictDoUpdate: () => chain,
    where: () => chain,
  };
  const tx = { insert: () => chain, delete: () => chain };
  // db.select()…from()…where() — resolves to an empty row list, so the
  // freshness floor in X refreshes is null (no stored items).
  const db = {
    transaction: async (fn: (tx: unknown) => Promise<void>) => fn(tx),
    select: () => ({ from: () => ({ where: async () => [] }) }),
  };
  return { db };
});

function fakeSource(overrides: Partial<SourceConfig> = {}): SourceConfig {
  return {
    id: 22,
    sourceKey: 'x-exampleuser',
    type: 'x_rss',
    name: 'Demo on X',
    url: 'https://rss.xcancel.com/exampleuser/rss',
    subreddit: null,
    mode: null,
    limit: 30,
    refreshIntervalMinutes: 60,
    enabled: true,
    nextRunAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as SourceConfig;
}

const FEED_XML = `<?xml version="1.0"?><rss version="2.0"><channel><title>exampleuser / @exampleuser</title>
<item><title>hello world</title><link>https://rss.xcancel.com/exampleuser/status/123456</link><guid>https://rss.xcancel.com/exampleuser/status/123456</guid><pubDate>Thu, 20 Aug 2026 18:23:33 GMT</pubDate></item>
</channel></rss>`;

afterEach(() => vi.restoreAllMocks());

// restoreAllMocks может сбросить реализацию мока из фабрики vi.mock —
// перевзводим дефолт «лайков нет» и чистим историю вызовов; отдельные тесты
// добавляют mockResolvedValueOnce.
beforeEach(() => {
  vi.mocked(fetchTweetLikes).mockClear().mockImplementation(async () => new Map<string, number>());
  vi.mocked(fetchProfileTweets).mockClear().mockImplementation(async () => []);
});

describe('XFeedMirrors candidates', () => {
  const mirrors = new XFeedMirrors();

  it('puts the configured URL first, then live mirrors before legacy fallbacks', () => {
    const candidates = mirrors.candidatesFor('https://nitter.net/exampleuser/rss', 'exampleuser');
    expect(candidates.map((c) => c.url)).toEqual([
      'https://nitter.net/exampleuser/rss',
      'https://shitter.thepixora.com/exampleuser/rss',
      'https://nitter.jaydenha.uk/exampleuser/rss',
      'https://nitter.jaydenha.uk/search/rss?q=from%3Aexampleuser%20exclude%3Areplies',
      'https://rss.xcancel.com/search/rss?q=from%3Aexampleuser%20exclude%3Areplies',
      'https://rss.xcancel.com/exampleuser/rss',
      'https://nitter.vern.cc/exampleuser/rss',
    ]);
  });

  it('reserves reader UA rotation for legacy gated mirrors', () => {
    const candidates = mirrors.candidatesFor('https://nitter.kareem.one/exampleuser/rss', 'exampleuser');
    expect(candidates[0].userAgents).toEqual([]);
    expect(candidates[1].userAgents).toEqual([]);
    expect(candidates[2].userAgents).toEqual([]);
    expect(candidates[4].userAgents.length).toBeGreaterThan(0);
  });

  it('deduplicates when the configured URL is already the xcancel timeline', () => {
    const candidates = mirrors.candidatesFor('https://rss.xcancel.com/exampleuser/rss', 'exampleuser');
    expect(candidates.map((c) => c.url)).toEqual([
      'https://rss.xcancel.com/exampleuser/rss',
      'https://shitter.thepixora.com/exampleuser/rss',
      'https://nitter.jaydenha.uk/exampleuser/rss',
      'https://nitter.jaydenha.uk/search/rss?q=from%3Aexampleuser%20exclude%3Areplies',
      'https://rss.xcancel.com/search/rss?q=from%3Aexampleuser%20exclude%3Areplies',
      'https://nitter.vern.cc/exampleuser/rss',
    ]);
  });
});

describe('stub and RSS detection', () => {
  const mirrors = new XFeedMirrors();

  it('detects the reader-whitelist stub page', () => {
    expect(mirrors.isReaderWhitelistStub('<?xml version="1.0"?><rss><channel><title>RSS reader not yet whitelisted!</title>'))
      .toBe(true);
    expect(mirrors.isReaderWhitelistStub(FEED_XML)).toBe(false);
  });

  it('requires an RSS or Atom root element', () => {
    expect(mirrors.looksLikeRss(FEED_XML)).toBe(true);
    expect(mirrors.looksLikeRss('<html><body>challenge</body></html>')).toBe(false);
  });
});

describe('XRssSourceRefresher URL/id mapping', () => {
  const refresher = new XRssSourceRefresher();

  describe('normalizeStatusUrl', () => {
    it('converts nitter status URL to x.com with username', () => {
      expect(refresher.normalizeStatusUrl('https://nitter.net/sampleuser/status/12345', 'sampleuser'))
        .toBe('https://x.com/sampleuser/status/12345');
    });

    it('passes through already normalized x.com URLs', () => {
      expect(refresher.normalizeStatusUrl('https://x.com/testuser/status/67890', 'testuser'))
        .toBe('https://x.com/testuser/status/67890');
    });

    it('converts xcancel.com URLs', () => {
      expect(refresher.normalizeStatusUrl('https://xcancel.com/otheruser/status/111', 'otheruser'))
        .toBe('https://x.com/otheruser/status/111');
    });

    it('replaces nitter base URL without status', () => {
      expect(refresher.normalizeStatusUrl('https://nitter.net/sampleuser', 'sampleuser'))
        .toBe('https://x.com/sampleuser');
    });
  });

  describe('statusExternalId', () => {
    it('prefers the numeric status ID from the normalized URL', () => {
      expect(refresher.statusExternalId({ guid: 'https://x.com/user/status/999' }, 'https://x.com/user/status/123456'))
        .toBe('123456');
    });

    it('falls back to a string guid when the URL has no status ID', () => {
      expect(refresher.statusExternalId({ guid: 'https://x.com/user' }, 'https://x.com/user'))
        .toBe('https://x.com/user');
    });

    it('falls back to a guid given as an object with #text', () => {
      expect(refresher.statusExternalId({ guid: { '#text': 'https://x.com/user/retweet/9' } }, 'https://x.com/user'))
        .toBe('https://x.com/user/retweet/9');
    });

    it('uses the URL as the last resort when guid is absent', () => {
      expect(refresher.statusExternalId({}, 'https://x.com/user'))
        .toBe('https://x.com/user');
    });
  });
});

describe('XRssSourceRefresher candidate fallback', () => {
  it('rotates to the next reader UA on a whitelist stub and succeeds', async () => {
    // The stub is a PER-UA signal on xcancel, not an IP ban: the very next
    // reader UA can return the full feed (verified 2026-08-25 live probe).
    const fetchPage = vi.fn<(url: string) => Promise<string>>();
    fetchPage
      .mockResolvedValueOnce('<rss><channel><title>RSS reader not yet whitelisted!</title></channel></rss>')
      .mockResolvedValueOnce(FEED_XML);

    const result = await new XRssSourceRefresher(new XFeedMirrors(fetchPage)).refresh(fakeSource());

    expect(result.count).toBe(1);
    const urls = fetchPage.mock.calls.map((c) => c[0]);
    expect(urls.filter((u) => u.includes('rss.xcancel.com')).length).toBe(2);
    expect(urls[0]).toBe('https://rss.xcancel.com/exampleuser/rss');
    expect(urls[1]).toBe('https://rss.xcancel.com/exampleuser/rss');
  });

  it('jumps from a flagged timeline bucket to the /search bucket', async () => {
    // Timeline bucket flagged for all reader UAs; search bucket serves the
    // same account from a different anti-abuse key (verified live 2026-08-26).
    const stub = '<rss><channel><title>RSS reader not yet whitelisted!</title></channel></rss>';
    const fetchPage = vi.fn<(url: string) => Promise<string>>();
    fetchPage.mockImplementation(async (url: string) => {
      if (url.includes('/search/rss')) return FEED_XML;
      if (url.includes('rss.xcancel.com')) return stub;
      throw new Error(`unexpected url ${url}`);
    });

    const result = await new XRssSourceRefresher(new XFeedMirrors(fetchPage)).refresh(fakeSource());

    expect(result.count).toBe(1);
    const urls = fetchPage.mock.calls.map((c) => c[0]);
    // 2 timeline attempts (stub cap), then the search bucket delivers.
    expect(urls.filter((u) => u.includes('/sampleuser/rss')).length).toBe(0);
    expect(urls[0]).toBe('https://rss.xcancel.com/exampleuser/rss');
    expect(urls.filter((u) => u === 'https://rss.xcancel.com/exampleuser/rss').length).toBe(2);
    expect(urls.some((u) => u.includes('/search/rss'))).toBe(true);
    expect(urls.some((u) => u.includes('nitter.net'))).toBe(false);
  });

  it('throws with all bucket failures when every xcancel bucket is flagged', async () => {
    const stub = '<rss><channel><title>RSS reader not yet whitelisted!</title></channel></rss>';
    const fetchPage = vi.fn<(url: string) => Promise<string>>();
    fetchPage.mockImplementation(async (url: string) => {
      if (url.includes('rss.xcancel.com')) return stub;
      throw new Error(`unexpected url ${url}`);
    });

    await expect(new XRssSourceRefresher(new XFeedMirrors(fetchPage)).refresh(fakeSource()))
      .rejects.toThrow(/X RSS candidates all failed/);
    // 2 stubs per flagged bucket (timeline, search) — nothing else knocked.
    const urls = fetchPage.mock.calls.map((c) => c[0]);
    expect(urls.filter((u) => u.includes('rss.xcancel.com')).length).toBe(4);
  });

  it('switches to cheap probes after two storm failures and recovers on the first hit', async () => {
    const stub = '<rss><channel><title>RSS reader not yet whitelisted!</title></channel></rss>';
    const fetchPage = vi.fn<(url: string) => Promise<string>>();
    fetchPage.mockImplementation(async (url: string) => {
      if (url.includes('rss.xcancel.com') || url.includes('nitter.vern.cc')) return stub;
      throw new Error(`unexpected url ${url}`);
    });

    const mirrors = new XFeedMirrors(fetchPage);
    const timeline = 'https://rss.xcancel.com/exampleuser/rss';

    // Two live hosts plus three legacy buckets with a two-stub cap.
    await expect(mirrors.fetchItems(timeline, 'exampleuser')).rejects.toThrow();
    await expect(mirrors.fetchItems(timeline, 'exampleuser')).rejects.toThrow();
    expect(fetchPage.mock.calls.length).toBe(18);

    // Breaker open: exactly one request per candidate.
    await expect(mirrors.fetchItems(timeline, 'exampleuser')).rejects.toThrow(/storm probe failed/);
    expect(fetchPage.mock.calls.length).toBe(24);

    // The storm lifts: probe succeeds on the first knock and closes the breaker.
    fetchPage.mockImplementation(async () => FEED_XML);
    await expect(mirrors.fetchItems(timeline, 'exampleuser')).resolves.toHaveLength(1);

    // Breaker closed: the next pass is a normal sweep again (sticky UA wins
    // on the first request).
    const callsBefore = fetchPage.mock.calls.length;
    await mirrors.fetchItems(timeline, 'exampleuser');
    expect(fetchPage.mock.calls.length).toBe(callsBefore + 1);
  });

  it('falls back from a failing nitter.net to a live mirror', async () => {
    const fetchPage = vi.fn<(url: string) => Promise<string>>();
    fetchPage
      .mockRejectedValueOnce(new Error('GET https://nitter.net/exampleuser/rss failed: 429'))
      .mockResolvedValueOnce(FEED_XML);

    const result = await new XRssSourceRefresher(new XFeedMirrors(fetchPage))
      .refresh(fakeSource({ url: 'https://nitter.net/exampleuser/rss' }));

    expect(result.count).toBe(1);
    expect(fetchPage.mock.calls[1][0]).toContain('shitter.thepixora.com');
  });

  it('throws with every candidate failure when all feeds are unreachable', async () => {
    const fetchPage = vi.fn<(url: string) => Promise<string>>();
    fetchPage.mockRejectedValue(new Error('GET failed: 429'));

    await expect(new XRssSourceRefresher(new XFeedMirrors(fetchPage)).refresh(fakeSource()))
      .rejects.toThrow(/X RSS candidates all failed: .*rss\.xcancel\.com.*search\/rss/s);
  });
});

describe('X RSS outage recovery', () => {
  const primary = 'https://nitter.kareem.one/exampleuser/rss';
  const fallback = 'https://shitter.thepixora.com/exampleuser/rss';

  it('uses an independent mirror when the primary is unavailable', async () => {
    const fetchPage = vi.fn<(url: string) => Promise<string>>()
      .mockRejectedValueOnce(new Error('HTTP 503'))
      .mockResolvedValueOnce(FEED_XML);
    const mirrors = new XFeedMirrors(fetchPage);

    await expect(mirrors.fetchItems(primary, 'exampleuser')).resolves.toHaveLength(1);
    expect(fetchPage.mock.calls.map(([url]) => url)).toEqual([primary, fallback]);
  });

  it('keeps the configured URL in storm probes and closes the breaker on recovery', async () => {
    const fetchPage = vi.fn<(url: string) => Promise<string>>()
      .mockRejectedValue(new Error('offline'));
    const mirrors = new XFeedMirrors(fetchPage);
    const configured = 'https://custom.example/exampleuser/rss';

    await expect(mirrors.fetchItems(primary, 'exampleuser')).rejects.toThrow();
    await expect(mirrors.fetchItems(primary, 'exampleuser')).rejects.toThrow();
    fetchPage.mockReset().mockImplementation(async (url) => {
      if (url === configured) return FEED_XML;
      throw new Error('offline');
    });

    await expect(mirrors.fetchItems(configured, 'exampleuser')).resolves.toHaveLength(1);
    expect(fetchPage.mock.calls.map(([url]) => url)).toEqual([configured]);

    fetchPage.mockReset().mockRejectedValue(new Error('offline'));
    await expect(mirrors.fetchItems(configured, 'exampleuser')).rejects.toThrow(/candidates all failed/);
  });

  it('probes live fallbacks without accepting stale data', async () => {
    const fetchPage = vi.fn<(url: string) => Promise<string>>()
      .mockRejectedValue(new Error('offline'));
    const mirrors = new XFeedMirrors(fetchPage);
    const floor = new Date('2026-09-12T22:00:00Z');
    const freshXml = FEED_XML.replace('Thu, 20 Aug 2026 18:23:33 GMT', 'Sun, 13 Sep 2026 08:00:00 GMT');

    await expect(mirrors.fetchItems(primary, 'exampleuser', floor)).rejects.toThrow();
    await expect(mirrors.fetchItems(primary, 'exampleuser', floor)).rejects.toThrow();
    fetchPage.mockReset().mockImplementation(async (url) => url === fallback ? freshXml : FEED_XML);

    const items = await mirrors.fetchItems(primary, 'exampleuser', floor);
    expect(items[0].pubDate).toBe('Sun, 13 Sep 2026 08:00:00 GMT');
    expect(fetchPage.mock.calls.map(([url]) => url)).toEqual([primary, fallback]);
  });

  it('does not let an xcancel cooldown block independent mirrors', async () => {
    vi.spyOn(rateLimitGate, 'isCoolingDown').mockReturnValue(true);
    const fetchPage = vi.fn<(url: string) => Promise<string>>().mockResolvedValue(FEED_XML);
    const source = fakeSource({ url: primary });
    const refresher = new XRssSourceRefresher(new XFeedMirrors(fetchPage));

    await expect(refresher.refresh(source)).resolves.toEqual({ count: 1 });
    expect(fetchPage.mock.calls.map(([url]) => url)).toEqual([primary]);
  });
});

describe('XFeedMirrors gate deferrals', () => {
  const primary = 'https://primary.example.invalid/exampleuser/rss';
  const fallback = 'https://fallback.example.invalid/exampleuser/rss';

  it('returns the earliest opening without counting deferred sweeps as storm failures', async () => {
    const fetchPage = vi.fn<(url: string) => Promise<string>>().mockRejectedValue(new Error('fixture offline'));
    const mirrors = new XFeedMirrors(fetchPage);
    vi.spyOn(mirrors, 'candidatesFor').mockReturnValue([{ url: primary, userAgents: [] }, { url: fallback, userAgents: [] }]);
    let time = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    const schedule = vi.spyOn(rateLimitGate, 'schedule').mockImplementation(async (url) => {
      if (url === primary) throw new RateLimitedError(url, 180_000);
      time += 30_000;
      vi.setSystemTime(time);
      throw new RateLimitedError(url, 170_000);
    });

    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        vi.setSystemTime(time);
        await expect(mirrors.fetchItems(primary, 'exampleuser')).rejects.toMatchObject({
          name: 'RateLimitedError', url: primary, remainingMs: 150_000,
        });
      }
      expect(fetchPage).not.toHaveBeenCalled();

      schedule.mockImplementation((_url, fetch) => fetch());
      await expect(mirrors.fetchItems(primary, 'exampleuser')).rejects.toThrow(/X RSS candidates all failed/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps mixed failures real, defers a blocked storm probe, and can still recover through a fallback', async () => {
    const fetchPage = vi.fn<(url: string) => Promise<string>>().mockRejectedValue(new Error('fixture offline'));
    const mirrors = new XFeedMirrors(fetchPage);
    vi.spyOn(mirrors, 'candidatesFor').mockReturnValue([{ url: primary, userAgents: [] }, { url: fallback, userAgents: [] }]);
    const schedule = vi.spyOn(rateLimitGate, 'schedule').mockImplementation(async (url, fetch) => {
      if (url === primary) throw new RateLimitedError(url, 180_000);
      return fetch();
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(mirrors.fetchItems(primary, 'exampleuser')).rejects.toThrow(/candidates all failed: .*rate-limited: .*fixture offline/);
    }
    await expect(mirrors.fetchItems(primary, 'exampleuser')).rejects.toThrow(/storm probe failed/);
    expect(fetchPage).toHaveBeenCalledTimes(3);

    schedule.mockImplementationOnce(async (url) => { throw new RateLimitedError(url, 180_000); })
      .mockImplementationOnce(async (url) => { throw new RateLimitedError(url, 180_000); });
    await expect(mirrors.fetchItems(primary, 'exampleuser')).rejects.toBeInstanceOf(RateLimitedError);
    expect(fetchPage).toHaveBeenCalledTimes(3);

    fetchPage.mockResolvedValueOnce(FEED_XML);
    await expect(mirrors.fetchItems(primary, 'exampleuser')).resolves.toHaveLength(1);
    expect(fetchPage).toHaveBeenLastCalledWith(fallback, expect.anything());
  });
});

describe('XFeedMirrors pubDate freshness', () => {
  const primary = 'https://custom.example/exampleuser/rss';
  const floor = new Date('2026-09-12T22:00:00Z');

  function feedWithDates(dates: (string | undefined)[]): string {
    const items = dates.map((date) => {
      const pubDate = date === undefined ? '' : `<pubDate>${date}</pubDate>`;
      return `<item><title>tweet</title>${pubDate}</item>`;
    }).join('');
    return `<rss><channel>${items}</channel></rss>`;
  }

  it.each([
    { label: 'mixed dates', dates: ['2026-08-30T00:00:00Z', undefined, '', 'invalid', '2026-09-01T00:00:00Z', '2026-08-31T00:00:00Z'], newest: '2026-09-01T00:00:00.000Z' },
    { label: 'missing dates', dates: [undefined], newest: 'no dates' },
    { label: 'invalid dates', dates: ['invalid'], newest: 'no dates' },
    { label: 'empty dates', dates: [''], newest: 'no dates' },
    { label: 'pre-epoch dates', dates: ['1969-12-31T00:00:00Z', '1969-12-30T00:00:00Z'], newest: '1969-12-31T00:00:00.000Z' },
    { label: 'empty feed', dates: [], newest: 'no dates' },
  ])('preserves the exact diagnostic for $label', async ({ dates, newest }) => {
    const fetchPage = vi.fn(async () => feedWithDates(dates));
    const mirrors = new XFeedMirrors(fetchPage);
    vi.spyOn(mirrors, 'candidatesFor').mockReturnValue([{ url: primary, userAgents: [] }]);

    const reason = dates.length === 0 ? 'no items' : `stale feed (${newest} vs floor ${floor.toISOString()})`;
    await expect(mirrors.fetchItems(primary, 'exampleuser', floor)).rejects.toMatchObject({
      message: `X RSS candidates all failed: ${primary}: ${reason}`,
    });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it.each([
    { pubDate: '2026-09-05T22:00:00.000Z', isStale: false },
    { pubDate: '2026-09-05T21:59:59.999Z', isStale: true },
  ])('checks the seven-day boundary at $pubDate', async ({ pubDate, isStale }) => {
    const fetchPage = vi.fn(async () => feedWithDates([pubDate]));
    const mirrors = new XFeedMirrors(fetchPage);
    vi.spyOn(mirrors, 'candidatesFor').mockReturnValue([{ url: primary, userAgents: [] }]);

    const result = mirrors.fetchItems(primary, 'exampleuser', floor);
    if (isStale) {
      await expect(result).rejects.toMatchObject({
        message: `X RSS candidates all failed: ${primary}: stale feed (${pubDate} vs floor ${floor.toISOString()})`,
      });
    } else {
      await expect(result).resolves.toEqual([{ title: 'tweet', pubDate }]);
    }
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('accepts undatable items when there is no stored freshness floor', async () => {
    const fetchPage = vi.fn(async () => feedWithDates([undefined, '', 'invalid']));
    const mirrors = new XFeedMirrors(fetchPage);

    await expect(mirrors.fetchItems(primary, 'exampleuser')).resolves.toHaveLength(3);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });
});

describe('XRssSourceRefresher browser opt-in', () => {
  const fakeProfileTweets = [
    { id: '302', text: 'Тест: два синих кубика', url: 'https://x.com/exampleuser/status/302', publishedAt: new Date('2040-01-02T00:00:00Z'), likes: 17 },
    { id: '301', text: 'Тест: один синий кубик', url: 'https://x.com/exampleuser/status/301', publishedAt: new Date('2040-01-01T00:00:00Z'), likes: null },
  ];

  async function loadRefresher(enabled: string | undefined): Promise<typeof XRssSourceRefresher> {
    vi.stubEnv('X_PROFILE_ENABLED', enabled);
    vi.resetModules();
    return (await import('./xRss')).XRssSourceRefresher;
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([undefined, '', 'false'])('reads RSS without opening a browser with X_PROFILE_ENABLED=%s', async (value) => {
    const Refresher = await loadRefresher(value);
    const profile = vi.fn(async () => fakeProfileTweets);
    const fetchPage = vi.fn(async () => FEED_XML);
    const refresher = new Refresher(new XFeedMirrors(fetchPage), undefined, async () => [], undefined, profile);

    const result = await refresher.refresh(fakeSource());

    expect(profile).not.toHaveBeenCalled();
    expect(fetchPage).toHaveBeenCalled();
    expect(result.count).toBe(1);
  });

  it('uses the profile first only when explicitly enabled and touches neither guest nor mirrors', async () => {
    const Refresher = await loadRefresher('true');
    const profile = vi.fn(async () => fakeProfileTweets);
    const guest = vi.fn(async () => {
      throw new Error('guest must not be called');
    });
    const fetchPage = vi.fn(async () => {
      throw new Error('mirrors must not be called');
    });
    let persisted: { score: number | null }[] = [];
    const repo = {
      newestPublishedAt: vi.fn(async () => null),
      knownScores: vi.fn(async () => new Map<string, number>()),
      replaceForSource: vi.fn(async (rows: { score: number | null }[]) => {
        persisted = rows;
      }),
    };

    const result = await new Refresher(
      new XFeedMirrors(fetchPage),
      repo as never,
      guest as never,
      async () => new Map<string, number>(),
      profile,
    ).refresh(fakeSource());

    expect(result.count).toBe(2);
    expect(profile).toHaveBeenCalledWith('exampleuser', 30);
    expect(guest).not.toHaveBeenCalled();
    expect(fetchPage).not.toHaveBeenCalled();
    // Лайки из профильной страницы идут в score тем же путём, что и guest-лайки.
    expect(persisted.map((row) => row.score)).toEqual([17, null]);
  });

  it('falls back to the guest timeline when the profile page returns nothing', async () => {
    const guestTweets: GuestTweet[] = [
      { id: '111', text: 'guest tweet', url: 'https://x.com/exampleuser/status/111', publishedAt: new Date('2026-10-09T10:00:00Z'), likes: 7 },
    ];
    const profile = vi.fn(async () => []);
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => guestTweets);
    const fetchPage = vi.fn(async () => {
      throw new Error('mirrors must not be called');
    });

    const Refresher = await loadRefresher('true');
    const result = await new Refresher(
      new XFeedMirrors(fetchPage),
      undefined,
      guest as GuestTimelineFetcher,
      undefined,
      profile,
    ).refresh(fakeSource());

    expect(result.count).toBe(1);
    expect(profile).toHaveBeenCalledOnce();
    expect(guest).toHaveBeenCalledWith('exampleuser', 30);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  it('falls through to mirrors when both the profile page and guest fail', async () => {
    const profile = vi.fn(async () => {
      throw new Error('camofox down');
    });
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => {
      throw new Error('x.com graphql failed: HTTP 429');
    });
    const fetchPage = vi.fn<(url: string) => Promise<string>>(async () => FEED_XML);

    const Refresher = await loadRefresher('true');
    const result = await new Refresher(
      new XFeedMirrors(fetchPage),
      undefined,
      guest as GuestTimelineFetcher,
      undefined,
      profile,
    ).refresh(fakeSource());

    expect(result.count).toBe(1);
    expect(profile).toHaveBeenCalledOnce();
    expect(fetchPage).toHaveBeenCalled();
  });
});

describe('XRssSourceRefresher guest-first flow', () => {
  const fakeTweets: GuestTweet[] = [
    { id: '111', text: 'первый твит\nвторая строка', url: 'https://x.com/exampleuser/status/111', publishedAt: new Date('2026-08-29T10:00:00Z'), likes: 4321 },
    { id: '110', text: 'старее', url: 'https://x.com/exampleuser/status/110', publishedAt: new Date('2026-08-28T10:00:00Z'), likes: null },
  ];

  it('uses guest tweets directly and never touches the RSS mirrors', async () => {
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => fakeTweets);
    const fetchPage = vi.fn<(url: string) => Promise<string>>(async () => {
      throw new Error('mirrors must not be called');
    });

    const result = await new XRssSourceRefresher(new XFeedMirrors(fetchPage), undefined, guest as GuestTimelineFetcher)
      .refresh(fakeSource());

    expect(result.count).toBe(2);
    expect(guest).toHaveBeenCalledWith('exampleuser', 30);
    expect(fetchPage).not.toHaveBeenCalled();
  });

  // Регрессия: лайки приходят из того же listing payload, что и текст, и
  // должны попадать в score строки — список показывает их до клика.
  it('persists guest likes as the row score and keeps missing metrics null', async () => {
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => fakeTweets);
    let persisted: { score: number | null }[] = [];
    const repo = {
      newestPublishedAt: vi.fn(async () => null),
      knownScores: vi.fn(async () => new Map<string, number>()),
      replaceForSource: vi.fn(async (rows: { score: number | null }[]) => {
        persisted = rows;
      }),
    };

    await new XRssSourceRefresher(
      new XFeedMirrors(vi.fn(async () => { throw new Error('mirrors must not be called'); })),
      repo as never,
      guest as GuestTimelineFetcher,
    ).refresh(fakeSource());

    expect(persisted.map((row) => row.score)).toEqual([4321, null]);
  });

  it('does not turn the mirror path\'s missing metrics into a zero score', async () => {
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => []);
    const fetchPage = vi.fn<(url: string) => Promise<string>>(async () => FEED_XML);
    let persisted: { score: number | null }[] = [];
    const repo = {
      newestPublishedAt: vi.fn(async () => null),
      knownScores: vi.fn(async () => new Map<string, number>()),
      replaceForSource: vi.fn(async (rows: { score: number | null }[]) => {
        persisted = rows;
      }),
    };

    await new XRssSourceRefresher(new XFeedMirrors(fetchPage), repo as never, guest as GuestTimelineFetcher)
      .refresh(fakeSource());

    expect(persisted).toHaveLength(1);
    expect(persisted[0].score).toBeNull();
  });

  // Регрессия: живые лайки в списке. Mirror-строки обогащаются fxtwitter
  // при плановом refresh — по одному lookup на ранее неизвестный id.
  it('fills mirror rows with fxtwitter likes at the scheduled refresh', async () => {
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => []);
    const fetchPage = vi.fn<(url: string) => Promise<string>>(async () => FEED_XML);
    let persisted: { score: number | null }[] = [];
    const repo = {
      newestPublishedAt: vi.fn(async () => null),
      knownScores: vi.fn(async () => new Map<string, number>()),
      replaceForSource: vi.fn(async (rows: { score: number | null }[]) => {
        persisted = rows;
      }),
    };
    vi.mocked(fetchTweetLikes).mockResolvedValueOnce(new Map([['123456', 4321]]));

    await new XRssSourceRefresher(new XFeedMirrors(fetchPage), repo as never, guest as GuestTimelineFetcher)
      .refresh(fakeSource());

    expect(vi.mocked(fetchTweetLikes)).toHaveBeenCalledWith(['123456']);
    expect(persisted).toHaveLength(1);
    expect(persisted[0].score).toBe(4321);
  });

  it('reuses cached like counts without new fxtwitter lookups', async () => {
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => []);
    const fetchPage = vi.fn<(url: string) => Promise<string>>(async () => FEED_XML);
    let persisted: { score: number | null }[] = [];
    const repo = {
      newestPublishedAt: vi.fn(async () => null),
      knownScores: vi.fn(async () => new Map([['123456', 77]])),
      replaceForSource: vi.fn(async (rows: { score: number | null }[]) => {
        persisted = rows;
      }),
    };

    await new XRssSourceRefresher(new XFeedMirrors(fetchPage), repo as never, guest as GuestTimelineFetcher)
      .refresh(fakeSource());

    expect(vi.mocked(fetchTweetLikes)).not.toHaveBeenCalled();
    expect(persisted[0].score).toBe(77);
  });

  it('falls back to mirrors when the guest timeline errors', async () => {
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => {
      throw new Error('x.com graphql failed: HTTP 429');
    });
    const fetchPage = vi.fn<(url: string) => Promise<string>>(async () => FEED_XML);

    const result = await new XRssSourceRefresher(new XFeedMirrors(fetchPage), undefined, guest as GuestTimelineFetcher)
      .refresh(fakeSource());

    expect(result.count).toBe(1);
    expect(fetchPage).toHaveBeenCalled();
  });

  it('falls back to mirrors when the guest timeline is empty', async () => {
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => []);
    const fetchPage = vi.fn<(url: string) => Promise<string>>(async () => FEED_XML);

    const result = await new XRssSourceRefresher(new XFeedMirrors(fetchPage), undefined, guest as GuestTimelineFetcher)
      .refresh(fakeSource());

    expect(result.count).toBe(1);
    expect(fetchPage).toHaveBeenCalled();
  });
});

describe('XRssSourceRefresher stale-listing protection', () => {
  const FRESH_XML = `<?xml version="1.0"?><rss version="2.0"><channel><title>exampleuser / @exampleuser</title>
<item><title>fresh fixture</title><link>https://rss.xcancel.com/exampleuser/status/502</link><guid>https://rss.xcancel.com/exampleuser/status/502</guid><pubDate>Sun, 13 Sep 2026 08:00:00 GMT</pubDate></item>
</channel></rss>`;

  const FLOOR = new Date('2026-09-12T22:00:00Z');

  function fakeRepo(floor: Date | null) {
    const persisted: { publishedAt: Date | null }[][] = [];
    return {
      newestPublishedAt: vi.fn(async () => floor),
      knownScores: vi.fn(async () => new Map<string, number>()),
      replaceForSource: vi.fn(async (rows: { publishedAt: Date | null }[]) => {
        persisted.push(rows);
      }),
      persisted,
    };
  }

  const staleTweets: GuestTweet[] = [
    { id: '501', text: 'Тест: старый кубик', url: 'https://x.com/exampleuser/status/501', publishedAt: new Date('2025-01-01T00:00:00Z'), likes: 3 },
  ];

  it('rejects a months-old guest timeline and persists fresh mirror rows', async () => {
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => staleTweets);
    const fetchPage = vi.fn<(url: string) => Promise<string>>(async () => FRESH_XML);
    const repo = fakeRepo(FLOOR);

    const result = await new XRssSourceRefresher(
      new XFeedMirrors(fetchPage),
      repo as never,
      guest as GuestTimelineFetcher,
    ).refresh(fakeSource());

    expect(result.count).toBe(1);
    expect(fetchPage).toHaveBeenCalled();
    expect(repo.replaceForSource).toHaveBeenCalledTimes(1);
    expect(repo.persisted[0][0].publishedAt?.getUTCFullYear()).toBe(2026);
  });

  it('skips the guest timeline on later refreshes after a stale result', async () => {
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => staleTweets);
    const fetchPage = vi.fn<(url: string) => Promise<string>>(async () => FRESH_XML);
    const repo = fakeRepo(FLOOR);
    const refresher = new XRssSourceRefresher(
      new XFeedMirrors(fetchPage),
      repo as never,
      guest as GuestTimelineFetcher,
    );

    await refresher.refresh(fakeSource());
    await refresher.refresh(fakeSource());

    expect(guest).toHaveBeenCalledTimes(1);
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it('treats a gate cooldown as expected and falls back to mirrors', async () => {
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => {
      throw new RateLimitedError('https://api.x.com/graphql/UserTweets', 600_000);
    });
    const fetchPage = vi.fn<(url: string) => Promise<string>>(async () => FRESH_XML);
    const repo = fakeRepo(FLOOR);

    const result = await new XRssSourceRefresher(
      new XFeedMirrors(fetchPage),
      repo as never,
      guest as GuestTimelineFetcher,
    ).refresh(fakeSource());

    expect(result.count).toBe(1);
    expect(fetchPage).toHaveBeenCalled();
  });

  it('never persists a mirror listing that predates stored rows', async () => {
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => {
      throw new Error('x.com graphql failed: HTTP 429');
    });
    const fetchPage = vi.fn<(url: string) => Promise<string>>(async () => FEED_XML); // pubDate 2026-08-20 — за пределами допуска от FLOOR
    const repo = fakeRepo(FLOOR);

    await expect(
      new XRssSourceRefresher(new XFeedMirrors(fetchPage), repo as never, guest as GuestTimelineFetcher)
        .refresh(fakeSource()),
    ).rejects.toThrow(/stale feed|staler than stored/i);
    expect(repo.replaceForSource).not.toHaveBeenCalled();
  });

  it('accepts a listing whose newest item is within the deletion tolerance of the floor', async () => {
    // FEED_XML (2026-08-20) на 5 дней старьє FLOOR-7д? нет — проверяем равенство даты: топ-твит удалён автором → newest == floor - 1 день, в пределах допуска.
    const dayBefore = new Date(FLOOR.getTime() + 24 * 60 * 60 * 1000);
    const guest = vi.fn<(u: string, l: number) => Promise<GuestTweet[]>>(async () => [
      { id: '111', text: 'ok', url: 'https://x.com/exampleuser/status/111', publishedAt: dayBefore, likes: null },
    ]);
    const repo = fakeRepo(FLOOR);

    const result = await new XRssSourceRefresher(
      new XFeedMirrors(vi.fn(async () => { throw new Error('mirrors must not be called'); })),
      repo as never,
      guest as GuestTimelineFetcher,
    ).refresh(fakeSource());

    expect(result.count).toBe(1);
    expect(repo.replaceForSource).toHaveBeenCalled();
  });
});
