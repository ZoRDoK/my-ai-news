import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeedItem } from '../db/schema';
import { buildSummaryContent } from './content';
import { buildSummaryPrompt } from './prompt';

const upstream = vi.hoisted(() => ({
  oauth: vi.fn(),
  browser: vi.fn(),
  rss: vi.fn(),
  reportWindow: vi.fn(),
  schedule: vi.fn(),
}));

vi.mock('../fetchers/redditOauth', () => ({
  redditOAuthClient: { threadContent: upstream.oauth },
}));
vi.mock('../fetchers/reddit-browser', () => ({
  redditBrowserProvider: { threadContent: upstream.browser },
}));
vi.mock('../fetchers/http', () => ({
  defaultHttpClient: { fetchTextWithHeaders: upstream.rss },
}));
vi.mock('../fetchers/rateLimit', () => ({
  rateLimitGate: {
    schedule: upstream.schedule,
    reportWindow: upstream.reportWindow,
  },
}));
vi.mock('../fetchers/xReplies', () => ({ fetchXReplies: vi.fn() }));

const threadXml = readFileSync(new URL('../fetchers/fixtures/reddit-thread.xml', import.meta.url), 'utf8');

const item = {
  id: 7,
  sourceConfigId: 1,
  externalId: 't3_abc',
  sourceType: 'reddit',
  mode: 'new',
  title: 'Сохранённый заголовок',
  body: 'Сохранённый текст',
  url: 'https://www.reddit.com/r/test/comments/abc/thread/',
  score: 10,
  commentsCount: 3,
  sortOrder: 0,
  viewed: false,
  publishedAt: null,
  firstSeenAt: new Date(),
  lastSeenAt: new Date(),
  updatedAt: new Date(),
} satisfies FeedItem;

beforeEach(() => {
  vi.resetAllMocks();
  upstream.oauth.mockRejectedValue(new Error('reddit OAuth listing 403'));
  upstream.browser.mockRejectedValue(new Error('Browser mocked; no live session in tests'));
  upstream.rss.mockResolvedValue({ body: threadXml, headers: new Headers() });
  upstream.schedule.mockImplementation((_url: string, request: () => Promise<unknown>) => request());
});

describe('Reddit summary content', () => {
  it('passes RSS comments to the prompt when OAuth returns 403', async () => {
    const content = await buildSummaryContent(item);
    const prompt = buildSummaryPrompt(content);

    expect(content.title).toBe('Тема треда');
    expect(content.body).toBe('Текст поста');
    expect(content.comments).toEqual([
      { score: null, body: 'Первое мнение: сбой подтверждается.' },
      { score: null, body: 'Второе мнение: есть обходной путь.' },
    ]);
    expect(prompt.user).toContain('Первое мнение: сбой подтверждается.');
    expect(prompt.user).toContain('Второе мнение: есть обходной путь.');
    expect(prompt.user).not.toContain('[0]');
    expect(prompt.user).not.toContain('[parent]');
    expect(prompt.user).not.toContain('[deleted]');
    expect(prompt.user).not.toContain('[removed]');
    expect(prompt.user).not.toContain('недоступны');
    expect(prompt.user).not.toContain('топ по голосам');
  });

  it('falls back to the stored post instead of failing when both sources fail', async () => {
    upstream.rss.mockRejectedValue(new Error('GET thread RSS failed: 429'));

    const content = await buildSummaryContent(item);

    expect(content.title).toBe(item.title);
    expect(content.body).toBe(item.body);
    expect(content.comments).toEqual([]);
    expect(content.commentsUnavailable).toBe(true);
    expect(buildSummaryPrompt(content).user).toContain('Комментарии сейчас недоступны');
  });

  it('retains OAuth scores, limits the sample to 15 and skips RSS on success', async () => {
    const comments = Array.from({ length: 20 }, (_, index) => ({
      score: 20 - index,
      body: `Комментарий ${index}`,
    }));
    upstream.oauth.mockResolvedValue({ title: 'OAuth', selftext: 'Текст', url: item.url, comments });

    const content = await buildSummaryContent(item);

    expect(content.comments).toEqual(comments.slice(0, 15));
    expect(buildSummaryPrompt(content).user).toContain('[20] Комментарий 0');
    expect(upstream.rss).not.toHaveBeenCalled();
  });

  it('accepts a genuine empty comment list without inventing comments or fetching RSS', async () => {
    upstream.oauth.mockResolvedValue({ title: 'Тема', selftext: '', url: item.url, comments: [] });

    const content = await buildSummaryContent({ ...item, commentsCount: 0 });

    expect(content.comments).toEqual([]);
    expect(content.body).toBe(item.body);
    expect(upstream.rss).not.toHaveBeenCalled();
  });

  it('uses the shared RSS rate gate and honours the server reset window', async () => {
    const headers = new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '12' });
    upstream.rss.mockResolvedValue({ body: threadXml, headers });

    await buildSummaryContent(item);

    expect(upstream.schedule).toHaveBeenCalledWith(
      'https://www.reddit.com/comments/abc/.rss?sort=top&limit=25',
      expect.any(Function),
    );
    expect(upstream.reportWindow).toHaveBeenCalledWith(
      'https://www.reddit.com/comments/abc/.rss?sort=top&limit=25',
      13_000,
    );
  });

  it.each([
    '<html><body>blocked</body></html>',
    threadXml.replace('t3_abc', 't3_other'),
    '<feed><entry><id>t3_abc</id><title>Тема</title></entry><entry><id>t1_x</id><content>unknown markup</content></entry></feed>',
  ])('falls back to stored content on a blocked, wrong-thread or malformed RSS payload', async (body) => {
    upstream.rss.mockResolvedValue({ body, headers: new Headers() });

    const content = await buildSummaryContent(item);

    expect(content.body).toBe(item.body);
    expect(content.comments).toEqual([]);
    expect(content.commentsUnavailable).toBe(true);
  });

  it('accepts a valid single-entry RSS thread with no comments', async () => {
    const body = '<feed><entry><id>t3_abc</id><title>Тема</title></entry></feed>';
    upstream.rss.mockResolvedValue({ body, headers: new Headers() });

    const content = await buildSummaryContent({ ...item, commentsCount: 0 });

    expect(content.comments).toEqual([]);
  });
});
