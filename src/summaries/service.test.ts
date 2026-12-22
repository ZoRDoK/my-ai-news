import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeedItem, ItemSummary } from '../db/schema';
import { buildSummaryContent } from './content';
import { completeChat } from './llm';
import { requestItemSummary } from './service';

const state = vi.hoisted(() => ({
  summaryRows: [] as unknown[],
  feedRows: [] as unknown[],
  inserts: [] as Record<string, unknown>[],
  updates: [] as Record<string, unknown>[],
}));

const readFeedRows = vi.fn(async () => state.feedRows);
const saveUpdate = vi.fn(async (values: Record<string, unknown>) => { state.updates.push(values); });
const logError = vi.hoisted(() => vi.fn());
vi.mock('../logger', () => ({ createLogger: () => ({ error: logError, info: vi.fn(), debug: vi.fn() }) }));

vi.mock('../db/client', async () => {
  const { getTableName } = await import('drizzle-orm');
  return {
    db: {
      select: () => ({
        from: (table: unknown) => {
          const rows = getTableName(table as never) === 'item_summaries' ? state.summaryRows : state.feedRows;
          return {
            where: () => ({
              limit: async () => rows,
              orderBy: () => ({ limit: readFeedRows }),
            }),
          };
        },
      }),
      insert: () => ({
        values: (values: Record<string, unknown>) => {
          state.inserts.push(values);
          return {
            onConflictDoUpdate: () => ({
              returning: async () => [{ id: 1, createdAt: new Date(), updatedAt: new Date(), ...values }],
            }),
          };
        },
      }),
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: () => saveUpdate(values),
        }),
      }),
    },
  };
});

vi.mock('./content', () => ({
  buildSummaryContent: vi.fn(async () => ({ kind: 'reddit', title: 't', url: 'u', body: 'b', comments: [] })),
}));
vi.mock('./llm', () => ({
  completeChat: vi.fn(async () => ({ text: 'Резюме', model: 'test-model', responseModel: 'test-model' })),
}));
vi.mock('./settings', () => ({
  resolveConfiguredSummaryTarget: vi.fn(async () => ({
    provider: 'opencode',
    model: 'deepseek-v4.1-flash',
    baseUrl: 'https://opencode.ai/zen/v1',
    reasoningEffort: 'high',
    apiKey: 'k',
    headers: {},
  })),
}));

function summaryRow(overrides: Partial<ItemSummary> = {}): ItemSummary {
  return {
    id: 1,
    sourceType: 'reddit',
    externalId: 't3_abc',
    status: 'pending',
    summary: null,
    error: null,
    model: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as ItemSummary;
}

function feedRow(overrides: Partial<FeedItem> = {}): FeedItem {
  return {
    id: 7,
    sourceConfigId: 1,
    externalId: 't3_abc',
    sourceType: 'reddit',
    mode: 'new',
    title: 'Пост',
    body: null,
    url: 'https://www.reddit.com/r/x/comments/abc/post/',
    score: 1,
    commentsCount: 2,
    sortOrder: 0,
    viewed: false,
    publishedAt: null,
    firstSeenAt: new Date(),
    lastSeenAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as FeedItem;
}

beforeEach(() => {
  state.summaryRows.length = 0;
  state.feedRows.length = 0;
  state.inserts.length = 0;
  state.updates.length = 0;
  readFeedRows.mockReset().mockImplementation(async () => state.feedRows);
  saveUpdate.mockClear();
  logError.mockClear();
  vi.mocked(completeChat).mockReset().mockResolvedValue({ text: 'Резюме', model: 'test-model', responseModel: 'test-model' });
});

describe('requestItemSummary', () => {
  it('returns a ready cached summary without inserting or calling the model', async () => {
    state.summaryRows.push(summaryRow({ status: 'ready', summary: 'готово' }));

    const row = await requestItemSummary('reddit', 't3_abc');

    expect(row?.status).toBe('ready');
    expect(row?.summary).toBe('готово');
    expect(state.inserts).toHaveLength(0);
    expect(completeChat).not.toHaveBeenCalled();
  });

  it('returns null when neither a summary nor a feed item exists', async () => {
    expect(await requestItemSummary('reddit', 't3_missing')).toBeNull();
    expect(state.inserts).toHaveLength(0);
  });

  it('inserts a pending row and generates in the background', async () => {
    state.feedRows.push(feedRow());

    const row = await requestItemSummary('reddit', 't3_abc');

    expect(row?.status).toBe('pending');
    expect(state.inserts).toHaveLength(1);
    await vi.waitFor(() => {
      expect(state.updates.some((update) => update.status === 'ready')).toBe(true);
    });
    expect(completeChat).toHaveBeenCalledTimes(1);
  });

  // Регрессия: ожидание исходного английского треда идёт в фоне и не
  // задерживает ответ POST — UI получает pending и продолжает поллинг.
  it('answers pending while the reddit thread content is still being fetched', async () => {
    state.feedRows.push(feedRow());
    let releaseContent: () => void = () => {};
    const contentFetched = new Promise<void>((resolve) => {
      releaseContent = resolve;
    });
    vi.mocked(buildSummaryContent).mockImplementationOnce(async () => {
      await contentFetched;
      return { kind: 'reddit', title: 't', url: 'u', body: 'b', comments: [] };
    });

    const row = await requestItemSummary('reddit', 't3_abc');

    expect(row?.status).toBe('pending');
    expect(completeChat).not.toHaveBeenCalled();

    releaseContent();
    await vi.waitFor(() => {
      expect(state.updates.some((update) => update.status === 'ready')).toBe(true);
    });
  });

  it('shares a pending POST even if a second feed read would finish after ready', async () => {
    state.feedRows.push(feedRow());
    let releaseRead!: () => void;
    const lateRead = new Promise<void>((resolve) => { releaseRead = resolve; });
    readFeedRows.mockImplementationOnce(async () => state.feedRows).mockImplementationOnce(async () => {
      await lateRead;
      return state.feedRows;
    });

    const first = requestItemSummary('reddit', 't3_abc');
    const second = requestItemSummary('reddit', 't3_abc');
    try {
      expect((await first)?.status).toBe('pending');
      await vi.waitFor(() => expect(state.updates).toEqual([expect.objectContaining({ status: 'ready' })]));
      state.summaryRows.push(summaryRow({ status: 'ready', summary: 'Резюме' }));
    } finally {
      releaseRead();
    }

    expect(await second).toBe(await first);
    expect((await requestItemSummary('reddit', 't3_abc'))?.status).toBe('ready');
    expect(state.inserts).toHaveLength(1);
    expect(completeChat).toHaveBeenCalledTimes(1);
  });

  it('shares the response until the ready write finishes, without blocking a different source type', async () => {
    const reddit = feedRow();
    const tweet = feedRow({ sourceType: 'x_rss' });
    readFeedRows.mockResolvedValueOnce([reddit]).mockResolvedValueOnce([tweet]);
    let release!: () => void;
    const writing = new Promise<void>((resolve) => { release = resolve; });
    saveUpdate.mockImplementationOnce(async () => writing);

    const first = requestItemSummary('reddit', reddit.externalId);
    try {
      expect((await first)?.status).toBe('pending');
      await vi.waitFor(() => expect(saveUpdate).toHaveBeenCalledTimes(1));
      expect(requestItemSummary('reddit', reddit.externalId)).toBe(first);
      const other = await requestItemSummary('x_rss', tweet.externalId);
      expect(other?.sourceType).toBe('x_rss');
      await vi.waitFor(() => expect(state.updates).toHaveLength(1));
      expect(requestItemSummary('reddit', reddit.externalId)).toBe(first);
      expect(completeChat).toHaveBeenCalledTimes(2);
    } finally {
      release();
    }

    state.summaryRows.push(summaryRow({ status: 'ready' }));
    await vi.waitFor(async () => expect((await requestItemSummary('reddit', reddit.externalId))?.status).toBe('ready'));
  });

  it('releases the key when preparing the pending POST fails', async () => {
    state.feedRows.push(feedRow());
    readFeedRows.mockRejectedValueOnce(new Error('feed read failed'));

    await expect(requestItemSummary('reddit', 't3_abc')).rejects.toThrow('feed read failed');
    expect((await requestItemSummary('reddit', 't3_abc'))?.status).toBe('pending');
    await vi.waitFor(() => expect(state.updates).toEqual([expect.objectContaining({ status: 'ready' })]));
  });

  it('re-kicks a pending row left by a restart and generates', async () => {
    state.summaryRows.push(summaryRow({ status: 'pending' }));
    state.feedRows.push(feedRow());

    const row = await requestItemSummary('reddit', 't3_abc');

    expect(row?.status).toBe('pending');
    expect(state.inserts).toHaveLength(1);
    await vi.waitFor(() => {
      expect(state.updates.some((update) => update.status === 'ready')).toBe(true);
    });
  });

  it('records a content-fetch failure without calling the model', async () => {
    state.feedRows.push(feedRow());
    vi.mocked(buildSummaryContent).mockRejectedValueOnce(new Error('X replies unavailable'));

    await requestItemSummary('reddit', 't3_abc');

    await vi.waitFor(() => {
      expect(state.updates.some((update) => update.status === 'error')).toBe(true);
    });
    expect(completeChat).not.toHaveBeenCalled();
    expect(state.updates.some((update) => update.status === 'ready')).toBe(false);
    const failed = state.updates.find((update) => update.status === 'error');
    expect(failed?.error).toBe('X replies unavailable');
  });

  it('keeps a pending row retryable if recording the generation error also fails', async () => {
    state.summaryRows.push(summaryRow());
    state.feedRows.push(feedRow());
    vi.mocked(buildSummaryContent)
      .mockRejectedValueOnce(new TypeError('private upstream content'))
      .mockRejectedValueOnce(new Error('still unavailable'));
    saveUpdate.mockRejectedValueOnce(new Error('private SQL parameters'));

    expect((await requestItemSummary('reddit', 't3_abc'))?.status).toBe('pending');
    await vi.waitFor(() => expect(logError).toHaveBeenCalledWith(
      { sourceType: 'reddit', externalId: 't3_abc', stage: 'prepare content', reason: 'TypeError', statusWriteFailure: 'Error' },
      'summary generation failed',
    ));
    expect(state.updates).toEqual([]);

    expect((await requestItemSummary('reddit', 't3_abc'))?.status).toBe('pending');
    await vi.waitFor(() => expect(state.updates).toEqual([expect.objectContaining({ status: 'error', error: 'still unavailable' })]));
    expect(completeChat).not.toHaveBeenCalled();
  });

  it('retries saving ready without calling the model again', async () => {
    state.feedRows.push(feedRow());
    saveUpdate.mockRejectedValueOnce(new Error('temporary database failure'));

    expect((await requestItemSummary('reddit', 't3_abc'))?.status).toBe('pending');
    await vi.waitFor(() => expect(state.updates).toEqual([expect.objectContaining({ status: 'ready', summary: 'Резюме' })]));
    expect(completeChat).toHaveBeenCalledTimes(1);
  });

  it('leaves ready untouched when both writes fail with unknown commit outcome', async () => {
    state.feedRows.push(feedRow());
    saveUpdate.mockImplementationOnce(async (values) => {
      state.summaryRows.push(summaryRow(values));
      throw new Error('connection lost after commit');
    }).mockRejectedValueOnce(new Error('database unavailable'));

    expect((await requestItemSummary('reddit', 't3_abc'))?.status).toBe('pending');
    await vi.waitFor(() => expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ stage: 'save ready', reason: 'Error' }),
      'summary ready write failed',
    ));
    expect(state.updates).toEqual([]);
    expect((await requestItemSummary('reddit', 't3_abc'))?.status).toBe('ready');
    expect(completeChat).toHaveBeenCalledTimes(1);
  });

  it('records the model error on the row', async () => {
    state.feedRows.push(feedRow());
    vi.mocked(completeChat).mockRejectedValueOnce(new Error('summary model HTTP 429: rate limited'));

    await requestItemSummary('reddit', 't3_abc');

    await vi.waitFor(() => {
      expect(state.updates.some((update) => update.status === 'error')).toBe(true);
    });
    const failed = state.updates.find((update) => update.status === 'error');
    expect(failed?.error).toBe('summary model HTTP 429: rate limited');
  });
});
