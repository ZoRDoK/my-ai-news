import { describe, expect, it } from 'vitest';
import type { SummaryContent } from './content';
import { buildSummaryPrompt } from './prompt';

const redditContent: SummaryContent = {
  kind: 'reddit',
  title: 'Заголовок поста',
  url: 'https://www.reddit.com/r/x/comments/abc/title/',
  body: 'Текст поста',
  comments: [
    { score: 10, body: 'Первый комментарий' },
    { score: 5, body: 'Второй комментарий' },
  ],
};

describe('buildSummaryPrompt', () => {
  it('asks for Russian and includes title, link, body and scored comments', () => {
    const { system, user } = buildSummaryPrompt(redditContent);
    expect(system).toContain('русском');
    expect(user).toContain('пост Reddit');
    expect(user).toContain('Заголовок поста');
    expect(user).toContain('https://www.reddit.com/r/x/comments/abc/title/');
    expect(user).toContain('Текст поста');
    expect(user).toContain('Комментарии (топ по голосам):\n[10] Первый комментарий\n[5] Второй комментарий');
  });

  it('requires attribution only to the Reddit authors present in the material', () => {
    const { system, user } = buildSummaryPrompt({
      ...redditContent,
      comments: [{ score: 2, body: 'u/alice: Мнение автора' }],
    });

    expect(system).toContain('укажи автора в формате u/имя');
    expect(system).toContain('не выдумывай авторов');
    expect(user).toContain('u/alice: Мнение автора');
  });

  it('does not add Reddit attribution rules for unnamed comments or X replies', () => {
    expect(buildSummaryPrompt(redditContent).system).not.toContain('укажи автора');
    expect(buildSummaryPrompt({ ...redditContent, kind: 'x_rss', comments: [{ score: 1, body: 'u/alice: Ответ' }] }).system)
      .not.toContain('укажи автора');
  });

  it('marks missing comments instead of letting the model invent them', () => {
    const { user } = buildSummaryPrompt({ ...redditContent, comments: [] });
    expect(user).toContain('Комментарии отсутствуют');
  });

  it('distinguishes unavailable comments from a thread without comments', () => {
    const { user } = buildSummaryPrompt({ ...redditContent, comments: [], commentsUnavailable: true });
    expect(user).toContain('Комментарии сейчас недоступны');
    expect(user).toContain('не утверждай, что их нет');
    expect(user).not.toContain('Комментарии отсутствуют');
  });

  it('drops scores and names the Reddit order when the source provides none', () => {
    const { user } = buildSummaryPrompt({
      ...redditContent,
      comments: [{ score: null, body: 'Комментарий без голосов' }],
    });
    expect(user).toContain('Комментарии (в порядке Reddit):');
    expect(user).toContain('Комментарий без голосов');
    expect(user).not.toContain('[null]');
  });

  it('keeps Reddit order and visible scores when only some scores are missing', () => {
    const { user } = buildSummaryPrompt({
      ...redditContent,
      comments: [
        { score: 0, body: 'Без голосов' },
        { score: null, body: 'Оценка скрыта' },
      ],
    });

    expect(user).toContain('Комментарии (в порядке Reddit):\n[0] Без голосов\nОценка скрыта');
  });

  it('uses the tweet wording and omits any comments section when there are no replies', () => {
    const { user } = buildSummaryPrompt({
      kind: 'x_rss',
      title: 'твит',
      url: 'https://x.com/a/status/1',
      body: 'текст твита',
      comments: [],
    });
    expect(user).toContain('твит');
    expect(user).toContain('текст твита');
    expect(user).not.toContain('Комментарии');
    expect(user).not.toContain('Ответы');
  });

  it('labels tweet replies by likes and keeps the author handle', () => {
    const { user } = buildSummaryPrompt({
      kind: 'x_rss',
      title: 'твит',
      url: 'https://x.com/a/status/1',
      body: 'текст твита',
      comments: [
        { score: 47, body: '@threepointone: sorry for tagging you' },
        { score: 15, body: '@manojlds: Internet Explorer era again' },
      ],
    });
    expect(user).toContain('Ответы (топ по лайкам):');
    expect(user).toContain('[47] @threepointone: sorry for tagging you');
    expect(user).toContain('[15] @manojlds: Internet Explorer era again');
    expect(user).not.toContain('Комментарии');
  });

  it('truncates a huge body and overlong comments', () => {
    const { user } = buildSummaryPrompt({
      ...redditContent,
      body: 'б'.repeat(10_000),
      comments: [{ score: 1, body: 'к'.repeat(2_000) }],
    });
    expect(user).not.toContain('б'.repeat(4_500));
    expect(user).not.toContain('к'.repeat(800));
    expect(user).toContain('…');
  });
});
