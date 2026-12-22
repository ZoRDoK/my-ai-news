import { afterEach, describe, expect, it, vi } from 'vitest';
import { RedditOAuthClient } from './redditOauth';

const TEST_CREDENTIALS = { genericClientId: 'test-generic-client' };

const client = new RedditOAuthClient(TEST_CREDENTIALS);

const TOKEN_URL = 'https://www.reddit.com/api/v1/access_token';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

function tokenResponse(name: string) {
  return new Response(JSON.stringify({ access_token: name, expires_in: 3600 }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function listingResponse(children: unknown[]) {
  return new Response(JSON.stringify({ data: { children } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('parseListingScores', () => {
  it('maps OAuth listing children by Reddit fullname', () => {
    const scores = client.parseListingScores({
      data: {
        children: [
          {
            data: {
              name: 't3_abc123',
              id: 'abc123',
              score: 49,
              num_comments: 8,
            },
          },
        ],
      },
    });

    expect(scores).toEqual(new Map([
      ['t3_abc123', { score: 49, commentsCount: 8 }],
      ['abc123', { score: 49, commentsCount: 8 }],
    ]));
  });

  it('synthesizes a fullname and defaults absent engagement fields', () => {
    const scores = client.parseListingScores({
      data: { children: [{ data: { id: 'x1' } }] },
    });
    expect(scores).toEqual(new Map([
      ['t3_x1', { score: 0, commentsCount: 0 }],
      ['x1', { score: 0, commentsCount: 0 }],
    ]));
  });

  it('retains real zero scores instead of treating them as missing', () => {
    const scores = client.parseListingScores({
      data: { children: [{ data: { name: 't3_zero', score: 0, num_comments: 0 } }] },
    });
    expect(scores.get('t3_zero')).toEqual({ score: 0, commentsCount: 0 });
  });

  it('ignores malformed entries and returns an empty map for malformed payloads', () => {
    expect(client.parseListingScores({ data: { children: [{ data: {} }] } })).toEqual(new Map());
    expect(client.parseListingScores(null)).toEqual(new Map());
    expect(client.parseListingScores({})).toEqual(new Map());
  });
});

// fetchListingScores contract tests. Only the network boundary (global fetch)
// is stubbed — a real Reddit API request must carry the right listing
// parameters and bearer token, otherwise Reddit silently returns data for
// the wrong sort/time window.
describe('fetchListingScores', () => {
  type RecordedCall = { url: string; init: RequestInit };

  it('requests the top/week listing with the bearer token and clamps limit to 100', async () => {
    const calls: RecordedCall[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (String(url) === TOKEN_URL) return tokenResponse('tok-1');
      return listingResponse([{ data: { name: 't3_abc', id: 'abc', score: 7, num_comments: 3 } }]);
    }));

    const fetchScores = (url: string, mode: Parameters<typeof client.listingScores>[1], limit: number) => new RedditOAuthClient(TEST_CREDENTIALS).listingScores(url, mode, limit);
    const scores = await fetchScores('localllama', 'top_week', 500);

    const listing = calls.find((c) => c.url !== TOKEN_URL);
    expect(listing).toBeDefined();
    const url = new URL(listing!.url);
    expect(url.origin + url.pathname).toBe('https://oauth.reddit.com/r/localllama/top.json');
    expect(url.searchParams.get('t')).toBe('week');
    expect(url.searchParams.get('limit')).toBe('100');
    expect((listing!.init.headers as Record<string, string>).Authorization).toBe('Bearer tok-1');
    expect(scores.get('t3_abc')).toEqual({ score: 7, commentsCount: 3 });
  });

  it('requests the new listing without a time window and clamps limit to 1', async () => {
    const calls: RecordedCall[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      if (String(url) === TOKEN_URL) return tokenResponse('tok-1');
      return listingResponse([]);
    }));

    const fetchScores = (url: string, mode: Parameters<typeof client.listingScores>[1], limit: number) => new RedditOAuthClient(TEST_CREDENTIALS).listingScores(url, mode, limit);
    await fetchScores('askscience', 'new', 0);

    const listing = calls.find((c) => c.url !== TOKEN_URL)!;
    const url = new URL(listing.url);
    expect(url.pathname).toBe('/r/askscience/new.json');
    expect(url.searchParams.get('t')).toBeNull();
    expect(url.searchParams.get('limit')).toBe('1');
  });

  it('re-authenticates once when the listing returns 401', async () => {
    const listingCalls: { auth: string }[] = [];
    let tokensIssued = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === TOKEN_URL) {
        tokensIssued += 1;
        return tokenResponse(`tok-${tokensIssued}`);
      }
      listingCalls.push({ auth: (init?.headers as Record<string, string>).Authorization });
      if (listingCalls.length === 1) {
        return new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 });
      }
      return listingResponse([{ data: { id: 'zz', score: 12, num_comments: 4 } }]);
    }));

    const fetchScores = (url: string, mode: Parameters<typeof client.listingScores>[1], limit: number) => new RedditOAuthClient(TEST_CREDENTIALS).listingScores(url, mode, limit);
    const scores = await fetchScores('sub', 'new', 10);

    expect(tokensIssued).toBe(2);
    expect(listingCalls.map((c) => c.auth)).toEqual(['Bearer tok-1', 'Bearer tok-2']);
    expect(scores.get('t3_zz')).toEqual({ score: 12, commentsCount: 4 });
  });

  it('skips the comments endpoint for 15 minutes after a 403 block', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-22T12:00:00Z'));
    try {
      const commentsCalls: string[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
        if (String(url) === TOKEN_URL) return tokenResponse('tok-1');
        commentsCalls.push(String(url));
        return new Response('<html>blocked</html>', { status: 403 });
      }));
      const threadClient = new RedditOAuthClient(TEST_CREDENTIALS);

      await expect(threadClient.threadContent('abc')).rejects.toThrow(/reddit OAuth listing 403/);
      await expect(threadClient.threadContent('abc')).rejects.toThrow(/recently returned 403/);
      expect(commentsCalls).toHaveLength(1);

      vi.setSystemTime(new Date('2026-10-22T12:15:01Z'));
      await expect(threadClient.threadContent('abc')).rejects.toThrow(/reddit OAuth listing 403/);
      expect(commentsCalls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps calling the comments endpoint after non-403 failures', async () => {
    const commentsCalls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      if (String(url) === TOKEN_URL) return tokenResponse('tok-1');
      commentsCalls.push(String(url));
      return new Response(JSON.stringify({ message: 'slow down' }), { status: 429 });
    }));
    const threadClient = new RedditOAuthClient(TEST_CREDENTIALS);

    await expect(threadClient.threadContent('abc')).rejects.toThrow(/reddit OAuth listing 429/);
    await expect(threadClient.threadContent('abc')).rejects.toThrow(/reddit OAuth listing 429/);
    expect(commentsCalls).toHaveLength(2);
  });

  it('throws when the listing fails with a non-401 error', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      if (String(url) === TOKEN_URL) return tokenResponse('tok-1');
      return new Response(JSON.stringify({ message: 'server error' }), { status: 500 });
    }));

    const fetchScores = (url: string, mode: Parameters<typeof client.listingScores>[1], limit: number) => new RedditOAuthClient(TEST_CREDENTIALS).listingScores(url, mode, limit);
    await expect(fetchScores('sub', 'new', 10)).rejects.toThrow(/reddit OAuth listing 500/);
  });
});

describe('threadContent', () => {
  it('rejects a malformed successful thread response so the RSS fallback can run', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      if (String(url) === TOKEN_URL) return tokenResponse('tok-1');
      return listingResponse([]);
    }));

    await expect(new RedditOAuthClient(TEST_CREDENTIALS).threadContent('abc')).rejects.toThrow(/invalid thread payload/);
  });

  it('accepts a complete thread response with genuinely no comments', async () => {
    const payload = [
      { data: { children: [{ data: { title: 'Тема', selftext: '', url: 'https://example.com' } }] } },
      { data: { children: [] } },
    ];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      if (String(url) === TOKEN_URL) return tokenResponse('tok-1');
      return new Response(JSON.stringify(payload), { status: 200 });
    }));

    const thread = await new RedditOAuthClient(TEST_CREDENTIALS).threadContent('abc');

    expect(thread.title).toBe('Тема');
    expect(thread.comments).toEqual([]);
  });
});

describe('parseThreadPayload', () => {
  it('flattens nested replies and sorts every comment by score', () => {
    const thread = client.parseThreadPayload([
      { data: { children: [{ data: { title: 'T', selftext: 'S', url: 'https://example.com' } }] } },
      {
        data: {
          children: [
            {
              data: {
                score: 5,
                body: 'top level',
                replies: { data: { children: [{ data: { score: 50, body: 'nested reply' } }] } },
              },
            },
            { data: { score: 10, body: 'second' } },
            { data: { score: 99, body: '   ' } },
          ],
        },
      },
    ]);

    expect(thread).toEqual({
      title: 'T',
      selftext: 'S',
      url: 'https://example.com',
      comments: [
        { score: 50, body: 'nested reply' },
        { score: 10, body: 'second' },
        { score: 5, body: 'top level' },
      ],
    });
  });

  it('skips deleted and removed bodies and keeps a null score for non-numeric scores', () => {
    const thread = client.parseThreadPayload([
      { data: { children: [{ data: { title: 'T' } }] } },
      {
        data: {
          children: [
            { data: { score: 3, body: '[deleted]' } },
            { data: { score: 3, body: '[removed]' } },
            { data: { body: 'без счёта' } },
          ],
        },
      },
    ]);

    expect(thread.comments).toEqual([{ score: null, body: 'без счёта' }]);
  });

  it('defaults missing pieces for an unexpected payload', () => {
    expect(client.parseThreadPayload(null)).toEqual({ title: '', selftext: '', url: '', comments: [] });
  });
});

describe('RedditOAuthClient credentials', () => {
  it('skips OAuth when no client ID is configured', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const clientWithoutCredentials = new RedditOAuthClient({});

    await expect(clientWithoutCredentials.listingScores('sub', 'new', 10)).rejects.toThrow(
      /reddit OAuth credentials are not configured/,
    );
    await expect(clientWithoutCredentials.threadContent('abc')).rejects.toThrow(
      /reddit OAuth credentials are not configured/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requests an installed-client grant with the configured client ID and no password', async () => {
    vi.stubEnv('REDDIT_OAUTH_GENERIC_CLIENT_ID', ' test-env-client ');
    vi.resetModules();
    const { redditOAuthClient } = await import('./redditOauth');
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        if (init?.method === 'POST') return tokenResponse('tok-1');
        return listingResponse([{ data: { name: 't3_generic', id: 'generic', score: 4, num_comments: 2 } }]);
      }),
    );

    const scores = await redditOAuthClient.listingScores('sub', 'new', 10);

    expect(calls).toHaveLength(2);
    const [grant, listing] = calls;
    expect(grant.url).toBe(TOKEN_URL);
    expect(grant.init.method).toBe('POST');
    const headers = new Headers(grant.init.headers);
    expect(headers.get('Authorization')).toBe(`Basic ${Buffer.from('test-env-client:').toString('base64')}`);
    expect(headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
    const body = new URLSearchParams(String(grant.init.body));
    expect(body.get('grant_type')).toBe('https://oauth.reddit.com/grants/installed_client');
    expect(body.get('device_id')).toMatch(/^[a-zA-Z0-9]{20}$/);
    expect(new Headers(listing.init.headers).get('Authorization')).toBe('Bearer tok-1');
    expect(scores.get('t3_generic')).toEqual({ score: 4, commentsCount: 2 });
  });
});
