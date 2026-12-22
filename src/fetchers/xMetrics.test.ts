import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchTweetLikes, parseFxLikes } from './xMetrics';

const okPayload = (likes: number) => ({ code: 200, tweet: { likes } });

describe('parseFxLikes', () => {
  it('reads the like count of a successful payload', () => {
    expect(parseFxLikes(okPayload(4321))).toBe(4321);
    expect(parseFxLikes(okPayload(0))).toBe(0);
  });

  it('returns null for non-200 codes, missing or non-numeric likes', () => {
    expect(parseFxLikes({ code: 404, tweet: { likes: 5 } })).toBeNull();
    expect(parseFxLikes({ code: 200, tweet: {} })).toBeNull();
    expect(parseFxLikes({ code: 200, tweet: { likes: '12' } })).toBeNull();
    expect(parseFxLikes(null)).toBeNull();
  });
});

describe('fetchTweetLikes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const json = (payload: unknown, status = 200) => ({
    status,
    ok: status >= 200 && status < 300,
    json: async () => payload,
  });

  it('collects counts per id and leaves failed lookups unknown', async () => {
    const fetchMock = vi.fn(async (url: string | URL) =>
      url.toString().endsWith('111') ? json(okPayload(42)) : json({ code: 500 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const likes = await fetchTweetLikes(['111', '222'], 0);

    expect(likes.get('111')).toBe(42);
    expect(likes.has('222')).toBe(false);
  });

  it('stops the whole pass when the endpoint refuses with 429', async () => {
    const fetchMock = vi.fn(async () => json({ code: 429 }, 429));
    vi.stubGlobal('fetch', fetchMock);

    const likes = await fetchTweetLikes(['1', '2', '3'], 0);

    expect(likes.size).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caps one pass at 30 unique lookups', async () => {
    const fetchMock = vi.fn(async () => json(okPayload(1)));
    vi.stubGlobal('fetch', fetchMock);
    const ids = Array.from({ length: 40 }, (_, index) => String(index));

    const likes = await fetchTweetLikes([...ids, ...ids], 0);

    expect(likes.size).toBe(30);
    expect(fetchMock).toHaveBeenCalledTimes(30);
  });
});
