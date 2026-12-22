import { afterEach, describe, expect, it, vi } from 'vitest';
import { XGuestTimelineClient } from './xGuest';
import { rateLimitGate } from './rateLimit';

describe('XGuestTimelineClient rate-limit accounting', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Regression: checking the status after schedule() recorded a success and
  // hid the 429 from the gate, so every channel kept hammering api.x.com.
  it('classifies a 429 response as a block so the host cools down', async () => {
    const send = vi.fn(async () => ({ statusCode: 429, body: '' }));
    const client = new XGuestTimelineClient(send, 'test-bearer');
    const reportBlock = vi.spyOn(rateLimitGate, 'reportBlock');

    await expect(client.fetchTweets('someone', 5)).rejects.toThrow(/HTTP 429/);

    // A block is recorded instead of a success, so the host cools down.
    expect(reportBlock).toHaveBeenCalledTimes(1);
    expect(reportBlock.mock.calls[0]?.[0]).toContain('api.x.com');
  });

  it('skips the guest timeline without a configured bearer', async () => {
    const send = vi.fn(async () => ({ statusCode: 200, body: '' }));
    const client = new XGuestTimelineClient(send, '');

    await expect(client.fetchTweets('someone', 5)).resolves.toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('XGuestTimelineClient listing metadata', () => {
  // Регрессия: список показывает лайки до клика, поэтому favorite_count из
  // того же timeline-ответа обязан попадать в GuestTweet.likes, а его
  // отсутствие — оставаться null (не 0).
  it('maps favorite_count into likes and keeps a missing metric null', async () => {
    const userLookup = { data: { user: { result: { rest_id: '42' } } } };
    const timeline = {
      data: {
        user: {
          result: {
            timeline: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        content: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                __typename: 'Tweet',
                                rest_id: '111',
                                legacy: {
                                  full_text: 'with likes',
                                  created_at: 'Thu, 20 Aug 2026 18:23:33 GMT',
                                  favorite_count: 1234,
                                },
                              },
                            },
                          },
                        },
                      },
                      {
                        content: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                __typename: 'Tweet',
                                rest_id: '110',
                                legacy: { full_text: 'no metric', created_at: 'Thu, 20 Aug 2026 17:00:00 GMT' },
                              },
                            },
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    };
    const send = vi.fn(async (url: string) => ({
      statusCode: 200,
      body: JSON.stringify(url.includes('UserByScreenName') ? userLookup : timeline),
    }));

    const tweets = await new XGuestTimelineClient(send, 'test-bearer').fetchTweets('ollama', 5);

    expect(tweets.map((tweet) => tweet.likes)).toEqual([1234, null]);
  });

  it.each([
    { date: 'Thu Aug 20 18:23:33 +0000 2026', expected: '2026-08-20T18:23:33.000Z' },
    { date: '2026-08-20T20:23:33+02:00', expected: '2026-08-20T18:23:33.000Z' },
    { date: undefined, expected: null },
    { date: '', expected: null },
    { date: 'invalid', expected: null },
  ])('maps created_at=$date to $expected', async ({ date, expected }) => {
    const userLookup = { data: { user: { result: { rest_id: '42' } } } };
    const entry = {
      content: {
        itemContent: {
          tweet_results: {
            result: { rest_id: '111', legacy: { full_text: 'dated tweet', created_at: date } },
          },
        },
      },
    };
    const timeline = {
      data: { user: { result: { timeline: { timeline: { instructions: [{ entries: [entry] }] } } } } },
    };
    const send = vi.fn()
      .mockResolvedValueOnce({ statusCode: 200, body: JSON.stringify(userLookup) })
      .mockResolvedValueOnce({ statusCode: 200, body: JSON.stringify(timeline) });

    const [tweet] = await new XGuestTimelineClient(send, 'test-bearer').fetchTweets('someone', 1);

    expect(tweet.publishedAt?.toISOString() ?? null).toBe(expected);
    expect(tweet.likes).toBeNull();
    expect(send).toHaveBeenCalledTimes(2);
  });
});
