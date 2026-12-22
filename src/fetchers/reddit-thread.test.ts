import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpFetchError } from './http';
import { RedditThreadFetcher, RedditThreadRssParser } from './reddit-thread';
import { RedditThreadCache } from './reddit-thread-cache';
import type { RedditThreadContent } from './redditOauth';

const browserFlag = vi.hoisted(() => ({ enabled: false, load: vi.fn() }));
vi.mock('./config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./config')>();
  return {
    ...actual,
    fetcherConfig: { ...actual.fetcherConfig, get redditBrowserEnabled() { return browserFlag.enabled; } },
  };
});
vi.mock('./reddit-browser', () => ({ redditBrowserProvider: { threadContent: browserFlag.load } }));

const feed = await readFile(new URL('./fixtures/reddit-thread.xml', import.meta.url), 'utf8');

const oauth = { threadContent: vi.fn() };
const http = { fetchTextWithHeaders: vi.fn() };
const gate = { schedule: vi.fn(), reportWindow: vi.fn() };

let cacheDir = '';
let cache: RedditThreadCache;

beforeEach(async () => {
  vi.resetAllMocks();
  browserFlag.enabled = false;
  gate.schedule.mockImplementation((_url: string, request: () => Promise<unknown>) => request());
  http.fetchTextWithHeaders.mockResolvedValue({ body: feed, headers: new Headers() });
  oauth.threadContent.mockRejectedValue(new Error('reddit OAuth listing 403'));
  cacheDir = await mkdtemp(path.join(os.tmpdir(), 'ai-news-thread-test-'));
  cache = new RedditThreadCache(cacheDir, 3_600_000);
});

afterEach(async () => {
  await rm(cacheDir, { recursive: true, force: true });
});

function fetcher(browser: { threadContent: (postId: string) => Promise<RedditThreadContent> } | null = null): RedditThreadFetcher {
  return new RedditThreadFetcher(oauth, http, gate, cache, undefined, browser);
}

const cachedThread: RedditThreadContent = {
  title: 'Тема треда',
  selftext: 'Текст поста',
  url: 'https://www.reddit.com/r/test/comments/abc/thread/',
  comments: [{ score: null, body: 'u/топикстартер: предыдущая загрузка' }],
};

describe('RedditThreadRssParser', () => {
  const parser = new RedditThreadRssParser();

  it('keeps post text, drops deleted/removed comments and prefixes the author', () => {
    const xml = feed.replace(
      '<id>t1_first</id>',
      '<id>t1_first</id><author><name>/u/иван</name></author>',
    );

    const thread = parser.parse(xml, 'abc');

    expect(thread.title).toBe('Тема треда');
    expect(thread.selftext).toBe('Текст поста');
    expect(thread.comments).toEqual([
      { score: null, body: 'u/иван: Первое мнение: сбой подтверждается.' },
      { score: null, body: 'Второе мнение: есть обходной путь.' },
    ]);
  });

  it('rejects a feed of another post and a comment without markup', () => {
    expect(() => parser.parse(feed.replace('t3_abc', 't3_other'), 'abc')).toThrow(/no matching thread/);
    expect(() =>
      parser.parse(
        '<feed><entry><id>t3_abc</id><title>Тема</title></entry><entry><id>t1_x</id><content>unknown</content></entry></feed>',
        'abc',
      ),
    ).toThrow(/no body/);
  });
});

describe('RedditThreadFetcher', () => {
  it('does not touch the configured browser when the feature flag is off', async () => {
    await new RedditThreadFetcher(oauth, http, gate, cache).fetch('abc');

    expect(browserFlag.load).not.toHaveBeenCalled();
    expect(http.fetchTextWithHeaders).toHaveBeenCalledOnce();
  });

  it('selects the configured browser when the feature flag is on', async () => {
    browserFlag.enabled = true;
    browserFlag.load.mockResolvedValue(cachedThread);

    expect(await new RedditThreadFetcher(oauth, http, gate, cache).fetch('abc')).toEqual(cachedThread);
    expect(browserFlag.load).toHaveBeenCalledWith('abc');
    expect(http.fetchTextWithHeaders).not.toHaveBeenCalled();
  });
  it('uses the enabled browser before OAuth/Atom and caches the real thread', async () => {
    const browser = { threadContent: vi.fn().mockResolvedValue(cachedThread) };

    expect(await fetcher(browser).fetch('abc')).toEqual(cachedThread);
    expect(browser.threadContent).toHaveBeenCalledWith('abc');
    expect(oauth.threadContent).not.toHaveBeenCalled();
    expect(http.fetchTextWithHeaders).not.toHaveBeenCalled();
    expect(await cache.load('abc')).toEqual(cachedThread);
  });

  it.each(['Reddit browser response 403', 'Reddit browser timeout'])('falls back to Atom on %s', async (reason) => {
    const browser = { threadContent: vi.fn().mockRejectedValue(new Error(reason)) };

    const thread = await fetcher(browser).fetch('abc');

    expect(thread.comments).toHaveLength(2);
    expect(oauth.threadContent).toHaveBeenCalledOnce();
    expect(http.fetchTextWithHeaders).toHaveBeenCalledOnce();
  });
  it('loads comments from the Atom feed when the OAuth router is blocked', async () => {
    const thread = await fetcher().fetch('abc');

    expect(thread.comments).toHaveLength(2);
    expect(http.fetchTextWithHeaders).toHaveBeenCalledWith(
      'https://www.reddit.com/comments/abc/.rss?sort=top&limit=25',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it('prefers OAuth comments (they carry scores) when Reddit serves them', async () => {
    const scored: RedditThreadContent = {
      title: 'OAuth',
      selftext: '',
      url: '',
      comments: [{ score: 12, body: 'с оценкой' }],
    };
    oauth.threadContent.mockResolvedValue(scored);

    expect(await fetcher().fetch('abc')).toEqual(scored);
    expect(http.fetchTextWithHeaders).not.toHaveBeenCalled();
  });

  it('retries a 429 thread request and returns the feed once Reddit reopens', async () => {
    const blocked = new HttpFetchError(
      'https://www.reddit.com/comments/abc/.rss',
      429,
      new Headers({ 'x-ratelimit-reset': '7' }),
    );
    http.fetchTextWithHeaders.mockRejectedValueOnce(blocked).mockResolvedValue({ body: feed, headers: new Headers() });

    const thread = await fetcher().fetch('abc');

    expect(thread.comments).toHaveLength(2);
    expect(http.fetchTextWithHeaders).toHaveBeenCalledTimes(2);
  });

  it('gives up after the attempt budget and reuses the last real thread', async () => {
    await cache.save('abc', cachedThread);
    http.fetchTextWithHeaders.mockRejectedValue(new HttpFetchError('https://www.reddit.com/x', 429, new Headers()));

    const thread = await fetcher().fetch('abc');

    expect(thread).toEqual(cachedThread);
    expect(http.fetchTextWithHeaders).toHaveBeenCalledTimes(3);
  });

  it('throws only when both the feed and the cache are empty', async () => {
    http.fetchTextWithHeaders.mockRejectedValue(new HttpFetchError('https://www.reddit.com/x', 403, new Headers()));

    await expect(fetcher().fetch('abc')).rejects.toThrow(/403/);
    // One blocked route is not retried: the 403 will not change in 60s.
    expect(http.fetchTextWithHeaders).toHaveBeenCalledTimes(1);
  });

  it('holds the next request back when the served response spent the window', async () => {
    http.fetchTextWithHeaders.mockResolvedValue({
      body: feed,
      headers: new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '12' }),
    });

    await fetcher().fetch('abc');

    expect(gate.reportWindow).toHaveBeenCalledWith('https://www.reddit.com/comments/abc/.rss?sort=top&limit=25', 13_000);
  });

  it('caches the loaded thread for the next summary', async () => {
    await fetcher().fetch('abc');
    const stored = JSON.parse(await readFile(path.join(cacheDir, 'abc.json'), 'utf8')) as { thread: RedditThreadContent };

    expect(stored.thread.comments).toHaveLength(2);
  });
});
