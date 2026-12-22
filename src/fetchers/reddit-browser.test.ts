import { chmod, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentBrowserResponse } from './agentBrowserClient';
import { parseBrowserThread, RedditBrowserProvider } from './reddit-browser';
import { RateLimitedError } from './rateLimit';

const { execute, info } = vi.hoisted(() => ({ execute: vi.fn(), info: vi.fn() }));
vi.mock('../logger', () => ({ createLogger: () => ({ info, warn: vi.fn() }) }));
vi.mock('../db/client', () => ({
  db: { transaction: (run: (tx: { execute: typeof execute }) => Promise<unknown>) => run({ execute }) },
}));

const LISTING = 'https://www.reddit.com/r/node/top/?t=week';
const post = {
  id: 't3_xyz', subreddit: 'node', permalink: '/r/node/comments/xyz/topic/',
  title: 'Topic', body: 'Post text', published: '2026-11-19T18:11:37.560000+0000',
  score: '0', comments: '14',
};

function listingPage(overrides: Record<string, unknown> = {}): AgentBrowserResponse {
  return { success: true, data: { result: { status: 200, href: LISTING, posts: [post], ...overrides } } };
}

function payload(id = 'abc'): unknown[] {
  return [
    { data: { children: [{ kind: 't3', data: { name: `t3_${id}`, title: 'Тема', selftext: 'Пост', num_comments: 2 } }] } },
    {
      data: {
        children: [
          {
            kind: 't1',
            data: {
              name: 't1_parent', parent_id: `t3_${id}`, author: 'alice', body: 'Первый', score: 0,
              replies: {
                data: {
                  children: [
                    { kind: 't1', data: { name: 't1_reply', parent_id: 't1_parent', author: 'bob', body: 'Ответ', score: 20 } },
                    { kind: 't1', data: { name: 't1_deleted', parent_id: 't1_parent', body: '[deleted]', score: 3 } },
                    { kind: 'more', data: { name: 'more', children: ['unloaded'] } },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  ];
}

function page(id = 'abc', status = 200): AgentBrowserResponse {
  return { success: true, data: { result: { status, path: `/comments/${id}.json`, payload: payload(id) } } };
}

let profile = '';
const exec = vi.fn<(args: string[], timeoutMs: number) => Promise<AgentBrowserResponse>>();

beforeEach(async () => {
  profile = await mkdtemp(path.join(os.tmpdir(), 'reddit-browser-test-'));
  execute.mockReset().mockResolvedValue({ rows: [{ locked: true }] });
  info.mockClear();
  exec.mockReset();
  exec.mockImplementation(async (args) => args.includes('eval') ? page() : { success: true });
});

afterEach(async () => {
  await rm(profile, { recursive: true, force: true });
});

describe('Reddit browser HTML listings', () => {
  it('returns only matching unique posts, including zero score', async () => {
    exec.mockImplementation(async (args) => args.includes('eval')
      ? listingPage({ posts: [{ ...post, subreddit: 'elsewhere' }, post, post] })
      : { success: true });

    await expect(new RedditBrowserProvider(exec, profile).listing(LISTING, 10)).resolves.toEqual([{
      externalId: 't3_xyz', title: 'Topic', body: 'Post text',
      url: 'https://www.reddit.com/r/node/comments/xyz/topic/',
      publishedAt: new Date('2026-11-19T18:11:37.560Z'), score: 0, commentsCount: 14,
    }]);
    expect(exec.mock.calls[0][0].at(-1)).toBe(LISTING);
    expect(info).toHaveBeenCalledWith({ subreddit: 'node', period: 'week', limit: 10, sampledCards: 3, count: 1 },
      'Reddit browser listing shorter than requested');
  });

  it.each([403, 429])('propagates HTTP %s to the rate gate without retry', async (status) => {
    exec.mockImplementation(async (args) => args.includes('eval') ? listingPage({ status }) : { success: true });

    await expect(new RedditBrowserProvider(exec, profile).listing(LISTING, 10)).rejects.toMatchObject({ statusCode: status });
    expect(exec.mock.calls.filter(([args]) => args.includes('open'))).toHaveLength(1);
  });

  it('rejects a challenge page even when it reports HTTP 200', async () => {
    exec.mockImplementation(async (args) => args.includes('eval') ? listingPage({ challenge: true }) : { success: true });

    await expect(new RedditBrowserProvider(exec, profile).listing(LISTING, 10)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('defers without touching the browser when another process holds the profile lock', async () => {
    execute.mockResolvedValue({ rows: [{ locked: false }] });
    await expect(new RedditBrowserProvider(exec, profile).listing(LISTING, 10)).rejects.toBeInstanceOf(RateLimitedError);
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('parseBrowserThread', () => {
  it('keeps author, zero score, traversal order and reply parent/depth, skipping deleted/more', () => {
    const thread = parseBrowserThread(payload(), 'abc');

    expect(thread.title).toBe('Тема');
    expect(thread.selftext).toBe('Пост');
    expect(thread.comments).toEqual([
      { id: 't1_parent', parentId: 't3_abc', author: 'alice', depth: 0, order: 0, score: 0, body: 'u/alice: Первый' },
      { id: 't1_reply', parentId: 't1_parent', author: 'bob', depth: 1, order: 1, score: 20, body: 'u/bob: Ответ' },
    ]);
  });

  it.each([null, {}, [], payload('other')])('rejects a malformed or different thread', (data) => {
    expect(() => parseBrowserThread(data, 'abc')).toThrow(/no matching thread/);
  });

  it('rejects a malformed comment rather than pretending the thread is empty', () => {
    const broken = [
      { data: { children: [{ data: { name: 't3_abc', title: 'Тема' } }] } },
      { data: { children: [{ kind: 't1', data: { name: 't1_x', parent_id: 't3_abc' } }] } },
    ];

    expect(() => parseBrowserThread(broken, 'abc')).toThrow(/invalid comment/);
  });

  it('accepts a genuine empty thread but rejects missing comments of a populated one', () => {
    const empty = [{ data: { children: [{ data: { name: 't3_abc', title: 'Без комментариев', num_comments: 0 } }] } }, { data: { children: [] } }];

    expect(parseBrowserThread(empty, 'abc').comments).toEqual([]);
    empty[0].data.children[0].data!.num_comments = 4;
    expect(() => parseBrowserThread(empty, 'abc')).toThrow(/no readable comments/);
  });
});

describe('RedditBrowserProvider', () => {
  it('starts lazily and reuses the same headless profile/options with an idle timeout', async () => {
    const provider = new RedditBrowserProvider(exec, profile);
    expect(exec).not.toHaveBeenCalled();

    const thread = await provider.threadContent('abc');

    expect(thread.comments).toHaveLength(2);
    expect(exec).toHaveBeenCalledTimes(2);
    const calls = exec.mock.calls.map(([args]) => args);
    expect(calls[0]).toEqual(expect.arrayContaining([
      '--headed', 'false', '--profile', profile, '--pin-tab', 'open',
      'https://www.reddit.com/comments/abc.json?raw_json=1&sort=top&limit=25',
    ]));
    expect(calls[1]).toContain('eval');
    expect(calls[0]).toEqual(expect.arrayContaining(['--idle-timeout', '60s']));
    expect(calls[0].slice(0, -2)).toEqual(calls[1].slice(0, -2));
    expect(exec.mock.calls[0][1]).toBeGreaterThan(0);
    expect(exec.mock.calls[0][1]).toBeLessThanOrEqual(30_000);
  });

  it.each([403, 429])('closes and rejects status %s without retrying the blocked route', async (status) => {
    exec.mockImplementation(async (args) => args.includes('eval') ? page('abc', status) : { success: true });

    await expect(new RedditBrowserProvider(exec, profile).threadContent('abc')).rejects.toThrow(`response ${status}`);
    expect(exec.mock.calls.filter(([args]) => args.includes('open'))).toHaveLength(1);
    expect(exec.mock.calls.at(-1)?.[0].at(-1)).toBe('close');
  });

  it('rejects a login redirect even with HTTP 200 and always closes', async () => {
    exec.mockImplementation(async (args) => args.includes('eval')
      ? { success: true, data: { result: { status: 200, path: '/login/', payload: null } } }
      : { success: true });

    await expect(new RedditBrowserProvider(exec, profile).threadContent('abc')).rejects.toThrow(/response 200/);
    expect(exec.mock.calls.at(-1)?.[0].at(-1)).toBe('close');
  });

  it('sanitizes CLI failures and cleans up after a timeout', async () => {
    exec.mockRejectedValueOnce(new Error('timed out; private CLI output'));

    const result = new RedditBrowserProvider(exec, profile).threadContent('abc');

    await expect(result).rejects.toThrow('Reddit browser timeout');
    await expect(result).rejects.not.toThrow('private CLI output');
    expect(exec.mock.calls.at(-1)?.[0].at(-1)).toBe('close');
  });

  it('retries only a startup EOF once, cleaning up before reopening', async () => {
    exec.mockRejectedValueOnce(new Error('Invalid response: EOF'));

    await expect(new RedditBrowserProvider(exec, profile).threadContent('abc')).resolves.toMatchObject({ title: 'Тема' });
    expect(exec.mock.calls.map(([args]) => args.includes('open') ? 'open' : args.includes('eval') ? 'eval' : 'close'))
      .toEqual(['open', 'close', 'open', 'eval']);
  });

  it('serializes concurrent reads through the same session', async () => {
    let current = '';
    let active = 0;
    let maxActive = 0;
    exec.mockImplementation(async (args) => {
      if (args.includes('open')) {
        current = args.at(-1)!.match(/comments\/([a-z]+)\.json/)![1];
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (args.includes('eval')) {
        active -= 1;
        return page(current);
      }
      return { success: true };
    });
    const provider = new RedditBrowserProvider(exec, profile);

    const threads = await Promise.all([provider.threadContent('abc'), provider.threadContent('def')]);

    expect(maxActive).toBe(1);
    expect(threads.map((thread) => thread.url)).toEqual(['https://www.reddit.com/comments/abc/', 'https://www.reddit.com/comments/def/']);
  });

  it('rejects invalid IDs, profiles inside the repository, and non-private profiles before launch', async () => {
    await expect(new RedditBrowserProvider(exec, profile).threadContent('../abc')).rejects.toThrow(/Invalid/);
    await expect(new RedditBrowserProvider(exec, process.cwd()).threadContent('abc')).rejects.toThrow(/outside/);
    await chmod(profile, 0o755);
    await expect(new RedditBrowserProvider(exec, profile).threadContent('abc')).rejects.toThrow(/0700/);
    expect(exec).not.toHaveBeenCalled();
  });
});
