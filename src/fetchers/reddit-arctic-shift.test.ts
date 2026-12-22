import { assert, describe, expect, it, vi } from 'vitest';
import { HttpFetchError } from './http';
import { ArcticShiftClient } from './reddit-arctic-shift';

const endpoint = 'https://arctic-shift.photon-reddit.com/api/posts/search';
const schedule = vi.fn();
const gate = {
  schedule<T>(url: string, request: () => Promise<T>): Promise<T> {
    schedule(url);
    return request();
  },
};
const row = {
  subreddit: 'LOCALlLaMA',
  id: 'test',
  title: ' Topic ',
  selftext: ' Text ',
  created_utc: 1_700_000_000,
  score: -2,
  num_comments: 0,
  permalink: 'https://example.com/untrusted',
};

describe('ArcticShiftClient', () => {
  it('uses the independent gate bucket and a timed request to the public posts search', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [row] }));
    const client = new ArcticShiftClient(gate, request);

    await expect(client.listing('LocalLLaMA', 3)).resolves.toEqual([{
      externalId: 't3_test',
      title: 'Topic',
      body: 'Text',
      url: 'https://www.reddit.com/r/LocalLLaMA/comments/test/',
      publishedAt: new Date(row.created_utc * 1000),
      score: -2,
      commentsCount: 0,
    }]);

    expect(schedule).toHaveBeenLastCalledWith(endpoint);
    expect(request).toHaveBeenCalledTimes(1);
    const [url, options] = request.mock.calls[0];
    expect(String(url)).toBe(`${endpoint}?subreddit=LocalLLaMA&limit=3&sort=desc`);
    expect(options).toMatchObject({ signal: expect.any(AbortSignal), redirect: 'manual' });
  });

  it('filters invalid and foreign posts, deduplicates IDs and omits deleted bodies', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [
      null,
      { ...row, id: 'foreign', subreddit: 'node' },
      { ...row, id: 'path/escape' },
      { ...row, id: 'noepoch', created_utc: 'yesterday' },
      { ...row, id: 'future', created_utc: Date.now() / 1000 + 1000 },
      { ...row, id: 'notitle', title: ' ' },
      { ...row, selftext: ' [removed] ', score: null, num_comments: -1 },
      { ...row, selftext: 'duplicate' },
      { ...row, id: 'marked', removed_by_category: 'deleted', created_utc: row.created_utc + 1 },
      { ...row, id: 'deleted', selftext: '[deleted]' },
    ] }));

    await expect(new ArcticShiftClient(gate, request).listing('LocalLLaMA', 10)).resolves.toEqual([
      expect.objectContaining({ externalId: 't3_marked', body: null }),
      expect.objectContaining({ externalId: 't3_test', body: null, score: null, commentsCount: null }),
      expect.objectContaining({ externalId: 't3_deleted', body: null }),
    ]);
  });

  it('passes HTTP status and rate limit headers to the gate without copying the response body', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response('not for logs', {
      status: 429, headers: { 'retry-after': '30' },
    }));
    const client = new ArcticShiftClient(gate, request);

    const error: unknown = await client.listing('LocalLLaMA', 10).catch((error: unknown) => error);

    assert.instanceOf(error, HttpFetchError);
    expect(error.statusCode).toBe(429);
    expect(error.message).toBe(`GET ${endpoint} failed: 429`);
    expect(error.headers?.get('retry-after')).toBe('30');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects a success response in an unexpected format', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ posts: [row] }));

    await expect(new ArcticShiftClient(gate, request).listing('LocalLLaMA', 10)).rejects.toThrow(/invalid/i);
  });
});
