import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SourceConfig } from '../db/schema';
import { fetcherConfig } from './config';
import { HttpFetchError } from './http';
import { RateLimitedError } from './rateLimit';
import { RedditSourceRefresher } from './reddit';

const { where, groupBy } = vi.hoisted(() => ({ where: vi.fn(), groupBy: vi.fn() }));
vi.mock('../db/client', () => ({
  db: { select: () => ({ from: () => ({ where }) }) },
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

const now = new Date('2026-11-19T20:00:00Z');
const publishedAt = new Date('2026-11-19T18:00:00Z');
const topDayUrl = 'https://www.reddit.com/r/node/top/?t=day';
const topWeekUrl = 'https://www.reddit.com/r/node/top/?t=week';
const archiveUrl = 'https://arctic-shift.photon-reddit.com/api/posts/search';
const source = { id: 10, sourceKey: 'reddit-node', subreddit: 'node', limit: 10 } as SourceConfig;
const post = {
  externalId: 't3_test', url: 'https://www.reddit.com/r/node/comments/test/',
  title: 'Topic', body: 'Text', publishedAt, score: 0, commentsCount: null,
};
const archived = {
  subreddit: 'node', id: 'archive', title: 'Archive topic', selftext: 'Archive text',
  created_utc: Date.parse('2026-11-19T19:00:00Z') / 1000, score: 1, num_comments: 2,
};
const saved = { ...post, mode: 'new', score: 10, commentsCount: 9 };

const listing = vi.fn();
const request = vi.fn<typeof fetch>();
const replaceForSource = vi.fn();
const scheduled = vi.fn<(url: string) => void>();
const rateGate = {
  schedule<T>(url: string, request: () => Promise<T>): Promise<T> {
    scheduled(url);
    return request();
  },
};

function makeRefresher(browser: { listing: typeof listing } | null = { listing }) {
  return new RedditSourceRefresher(browser, rateGate, { replaceForSource });
}

beforeEach(() => {
  where.mockReset().mockResolvedValue([]);
  groupBy.mockReset().mockResolvedValue([]);
  listing.mockReset().mockResolvedValue([post]);
  replaceForSource.mockReset().mockResolvedValue(undefined);
  scheduled.mockReset();
  request.mockReset().mockImplementation(async () => Response.json({ data: [archived] }));
  vi.stubGlobal('fetch', request);
  vi.spyOn(Date, 'now').mockReturnValue(now.getTime());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('reads new from the archive and writes the daily top before requesting the weekly top', async () => {
  where.mockResolvedValue([{ ...saved, mode: 'top_day' }]);
  let finishDailyWrite!: () => void;
  const dailyWrite = new Promise<void>((resolve) => { finishDailyWrite = resolve; });
  replaceForSource.mockImplementation((rows: Array<{ mode: string }>) =>
    rows[0]?.mode === 'top_day' ? dailyWrite : Promise.resolve());

  const result = makeRefresher().refresh(source, { modes: ['top_week', 'new', 'top_day'] });
  try {
    await vi.waitFor(() => expect(replaceForSource).toHaveBeenCalledTimes(2));
    expect(scheduled.mock.calls).toEqual([[topDayUrl], [archiveUrl]]);
    expect(replaceForSource.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ mode: 'top_day', score: 0, commentsCount: 9, sortOrder: 0 }),
    ]);
  } finally {
    finishDailyWrite();
  }

  await expect(result).resolves.toEqual({ count: 3 });
  expect(listing.mock.calls).toEqual([[topDayUrl, 10], [topWeekUrl, 10]]);
  expect(replaceForSource.mock.calls[2]?.[0]).toEqual([
    expect.objectContaining({ mode: 'top_week', externalId: post.externalId }),
  ]);
});

it('checks the age of each top separately; a fresh day does not hide a stale week', async () => {
  const cutoff = now.getTime() - fetcherConfig.redditTopStaleMinutes * 60_000;
  where.mockReturnValueOnce({ groupBy });
  groupBy.mockResolvedValue([
    { mode: 'top_day', last: new Date(cutoff) },
    { mode: 'top_week', last: new Date(cutoff - 1) },
  ]);

  await expect(makeRefresher().refresh(source)).resolves.toEqual({ count: 2 });
  expect(listing.mock.calls).toEqual([[topWeekUrl, 10]]);
  expect(request).toHaveBeenCalledOnce();
});

it('does not replace an empty daily top or read the archive for a tops-only request', async () => {
  listing.mockResolvedValueOnce([]);

  await expect(makeRefresher().refresh(source, { modes: ['top_day', 'top_week'] })).resolves.toEqual({ count: 1 });
  expect(request).not.toHaveBeenCalled();
  expect(replaceForSource).toHaveBeenCalledExactlyOnceWith(
    [expect.objectContaining({ mode: 'top_week' })], expect.any(Date),
  );
});

it.each([403, 429])('stops browser requests after HTTP %i but still saves archive new', async (status) => {
  const error = new HttpFetchError(topDayUrl, status);
  listing.mockRejectedValueOnce(error);

  await expect(makeRefresher().refresh(source, { modes: ['top_day', 'top_week', 'new'] })).rejects.toBe(error);
  expect(listing.mock.calls).toEqual([[topDayUrl, 10]]);
  expect(replaceForSource).toHaveBeenCalledExactlyOnceWith(
    [expect.objectContaining({ mode: 'new', externalId: 't3_archive' })], expect.any(Date),
  );
});

it('preserves the daily write and reports a late browser gate deferral', async () => {
  const error = new RateLimitedError(topWeekUrl, 5000);
  listing.mockResolvedValueOnce([post]).mockRejectedValueOnce(error);

  await expect(makeRefresher().refresh(source, { modes: ['top_week', 'top_day'] })).rejects.toBe(error);
  expect(listing.mock.calls).toEqual([[topDayUrl, 10], [topWeekUrl, 10]]);
  expect(replaceForSource).toHaveBeenCalledExactlyOnceWith(
    [expect.objectContaining({ mode: 'top_day' })], expect.any(Date),
  );
});

it('saves both browser tops even if Arctic Shift returns HTTP 429', async () => {
  request.mockResolvedValue(new Response(null, { status: 429 }));

  await expect(makeRefresher().refresh(source, { modes: ['top_day', 'top_week', 'new'] }))
    .rejects.toMatchObject({ statusCode: 429 });
  expect(replaceForSource.mock.calls.map(([rows]) => rows[0].mode)).toEqual(['top_day', 'top_week']);
});

it('does not mask HTTP 429 from the archive with a browser timeout', async () => {
  listing.mockRejectedValue(new Error('browser timeout'));
  request.mockResolvedValue(new Response(null, { status: 429 }));

  await expect(makeRefresher().refresh(source, { modes: ['top_day', 'new'] })).rejects.toMatchObject({ statusCode: 429 });
  expect(replaceForSource).not.toHaveBeenCalled();
});

it('treats an unchanged archive listing as successful and keeps previously known metrics', async () => {
  where.mockResolvedValue([saved]);
  request.mockResolvedValue(Response.json({ data: [{ ...archived, id: 'test', created_utc: publishedAt.getTime() / 1000 }] }));

  await expect(makeRefresher().refresh(source, { modes: ['new'] })).resolves.toEqual({ count: 1 });
  expect(listing).not.toHaveBeenCalled();
  expect(replaceForSource).toHaveBeenCalledExactlyOnceWith(
    [expect.objectContaining({ externalId: 't3_test', score: 10, commentsCount: 9, body: 'Text' })], expect.any(Date),
  );
});

it('fills new from the archive up to the collection limit even with the browser off', async () => {
  where.mockResolvedValue([saved]);
  request.mockResolvedValue(Response.json({ data: [archived, { ...archived, id: 'older', created_utc: archived.created_utc - 86400 * 2 }] }));

  await expect(makeRefresher(null).refresh({ ...source, limit: 3 })).resolves.toEqual({ count: 3 });
  expect(replaceForSource.mock.calls[0]?.[0].map((row: { externalId: string }) => row.externalId))
    .toEqual(['t3_archive', 't3_test', 't3_older']);
  expect(scheduled.mock.calls).toEqual([[archiveUrl]]);
});

it('preserves new when the archive is behind the cache', async () => {
  where.mockResolvedValue([{ ...saved, publishedAt: now }]);

  await expect(makeRefresher().refresh(source, { modes: ['new'] })).rejects.toThrow(/no items/);
  expect(replaceForSource).not.toHaveBeenCalled();
  expect(listing).not.toHaveBeenCalled();
});

it('does not replace new when the archive returns an empty listing', async () => {
  request.mockResolvedValue(Response.json({ data: [] }));

  await expect(makeRefresher().refresh(source, { modes: ['new'] })).rejects.toThrow(/no new listing/);
  expect(replaceForSource).not.toHaveBeenCalled();
});
