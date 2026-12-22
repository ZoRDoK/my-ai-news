import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_BROWSER_USER_AGENT } from './agentBrowserClient';
import { toProfileTweets, twitterSnowflakeDate, type RawProfileArticle } from './xProfile';

// Synthetic status: exactly 10^12 ms after the epoch, sequence 7.
const fixtureId = ((1_000_000_000_000n << 22n) + 7n).toString();
const firstArticle = { handle: '@fixture_bot', link: `/fixture_bot/status/${fixtureId}`, text: 'Тест: лунный чайник №1', likes: '1.2K' };
const secondArticle = { handle: '@fixture_bot', link: '/fixture_bot/status/202', text: 'Тест: лунный чайник №2', likes: '42' };

const agentBrowserExecMock = vi.fn();
vi.mock('./agentBrowserClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agentBrowserClient')>();
  return { ...actual, agentBrowserExec: vi.fn((...a) => agentBrowserExecMock(...a)) };
});

describe('twitterSnowflakeDate', () => {
  it('decodes a status id to its creation date', () => {
    expect(twitterSnowflakeDate(fixtureId)?.toISOString()).toBe('2042-07-13T03:29:34.657Z');
  });

  it('returns null for non-numeric or out-of-range ids', () => {
    expect(twitterSnowflakeDate('abc')).toBeNull();
    expect(twitterSnowflakeDate('')).toBeNull();
    expect(twitterSnowflakeDate('9'.repeat(20))).toBeNull();
  });
});

describe('toProfileTweets', () => {
  const rows: RawProfileArticle[] = [
    firstArticle,
    secondArticle,
    { ...firstArticle, text: 'дубль по id', likes: '1' },
    { handle: '@fixture_bot', link: '/fixture_bot', text: 'без статус-ссылки', likes: '5' },
    { handle: '@fixture_bot', link: '/fixture_bot/status/303', text: '   ', likes: '' },
    { handle: '@fixture_bot', link: '/fixture_bot/status/404', text: 'без лайков', likes: '' },
  ];

  it('maps articles to tweets with dates and parsed likes', () => {
    const tweets = toProfileTweets(rows, 'fixture_bot', 10);

    expect(tweets.map((tweet) => tweet.id)).toEqual([fixtureId, '202', '404']);
    expect(tweets[0].likes).toBe(1200);
    expect(tweets[0].publishedAt?.toISOString()).toBe('2042-07-13T03:29:34.657Z');
    expect(tweets[2].likes).toBeNull();
    expect(tweets[0].url).toBe(`https://x.com/fixture_bot/status/${fixtureId}`);
  });

  it('caps the result at the limit', () => {
    expect(toProfileTweets(rows, 'fixture_bot', 1)).toHaveLength(1);
  });
});

afterEach(() => {
  agentBrowserExecMock.mockReset();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it.each([undefined, '', 'false', '1', 'TRUE'])('does not open X profiles or replies with X_PROFILE_ENABLED=%s', async (value) => {
  vi.stubEnv('X_PROFILE_ENABLED', value);
  vi.stubGlobal('fetch', vi.fn());
  vi.resetModules();
  const { fetchProfileTweets } = await import('./xProfile');
  const { fetchXReplies } = await import('./xReplies');

  await expect(fetchProfileTweets('fixture_bot', 2)).resolves.toEqual([]);
  await expect(fetchXReplies('202', 2)).resolves.toEqual([]);
  expect(agentBrowserExecMock).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

describe('fetchProfileTweets (agent-browser backend)', () => {
  const firstSweep = [firstArticle];
  const secondSweep = [secondArticle];
  let fetchProfileTweets: typeof import('./xProfile').fetchProfileTweets;

  beforeEach(async () => {
    vi.stubEnv('X_PROFILE_ENABLED', 'true');
    vi.stubEnv('X_BROWSER', undefined);
    vi.resetModules();
    fetchProfileTweets = (await import('./xProfile')).fetchProfileTweets;
  });

  it('opens the profile page, scrolls for the tail and closes the session', async () => {
    vi.useFakeTimers();
    const calls: string[][] = [];
    let evaluated = 0;
    agentBrowserExecMock.mockImplementation(async (args: string[]) => {
      calls.push(args);
      if (args.includes('open')) return { success: true, data: {} };
      if (args.includes('eval')) {
        evaluated += 1;
        return { success: true, data: { result: evaluated === 1 ? firstSweep : [...firstSweep, ...secondSweep] } };
      }
      if (args.includes('close')) return { success: true, data: {} };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });

    const promise = fetchProfileTweets('fixture_bot', 2);
    await vi.advanceTimersByTimeAsync(3_000); // первый свип — рендер первого экрана
    await vi.advanceTimersByTimeAsync(2_000); // скролл + второй свип
    const tweets = await promise;

    expect(tweets.map((tweet) => tweet.id)).toEqual([fixtureId, '202']);
    expect(tweets[0].likes).toBe(1200);
    expect(calls[0]).toEqual(['--session', 'ai-news-x-profile', '--user-agent', AGENT_BROWSER_USER_AGENT, 'open', 'https://x.com/fixture_bot']);
    // между свипами — скролл тем же eval (выражение — window.scrollBy(...))
    expect(calls.some((args) => args.some((arg) => arg.startsWith('window.scrollBy')))).toBe(true);
    expect(calls.at(-1)).toEqual(['--session', 'ai-news-x-profile', 'close']);
  });

  it('returns an empty list when open fails and still closes the session', async () => {
    const calls: string[][] = [];
    agentBrowserExecMock.mockImplementation(async (args: string[]) => {
      calls.push(args);
      if (args.includes('open')) throw new Error('agent-browser open failed: Navigation failed');
      if (args.includes('close')) return { success: true, data: {} };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });

    await expect(fetchProfileTweets('fixture_bot', 10)).resolves.toEqual([]);
    expect(calls.at(-1)).toEqual(['--session', 'ai-news-x-profile', 'close']);
  });

  it('retries a transient open failure once and succeeds on the second attempt', async () => {
    vi.useFakeTimers();
    const openCalls: number[] = [];
    agentBrowserExecMock.mockImplementation(async (args: string[]) => {
      if (args.includes('open')) {
        openCalls.push(openCalls.length);
        if (openCalls.length === 1) throw new Error('agent-browser open failed: process error');
        return { success: true, data: {} };
      }
      if (args.includes('eval')) {
        return { success: true, data: { result: firstSweep } };
      }
      if (args.includes('close')) return { success: true, data: {} };
      throw new Error(`unexpected args: ${args.join(' ')}`);
    });

    const promise = fetchProfileTweets('fixture_bot', 1);
    await vi.advanceTimersByTimeAsync(1_500); // пауза между попытками open
    await vi.advanceTimersByTimeAsync(3_000); // первый свип — рендер первого экрана
    const tweets = await promise;

    expect(openCalls).toEqual([0, 1]); // два open: неудачный + успешный ретрай
    expect(tweets.map((tweet) => tweet.id)).toEqual([fixtureId]);
  });
});