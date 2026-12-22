import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileBucketStore, MemoryBucketStore } from './rate-limit-store';
import { HttpFetchError } from './http';
import { RateLimitGate, RateLimitedError } from './rateLimit';

const HOST = 'www.reddit.com';

let stateDir = '';

beforeEach(async () => {
  stateDir = await mkdtemp(path.join(os.tmpdir(), 'ai-news-rate-test-'));
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

describe('FileBucketStore', () => {
  it('keeps bucket state in the shared directory so a second process reads it', async () => {
    const writer = new FileBucketStore(stateDir);
    const reader = new FileBucketStore(stateDir);
    const cooldownUntil = Date.now() + 45_000;

    await writer.update(HOST, (state) => ({
      state: { ...state, lastRequestAt: 1_234, cooldownUntil, consecutiveBlocks: 2 },
      result: null,
    }));

    expect(await reader.read(HOST)).toEqual({ lastRequestAt: 1_234, cooldownUntil, consecutiveBlocks: 2 });
  });

  it('never lets two updates interleave on one bucket', async () => {
    const first = new FileBucketStore(stateDir);
    const second = new FileBucketStore(stateDir);
    const claims: number[] = [];

    const claim = (store: FileBucketStore) =>
      store.update(HOST, (state) => {
        const next = state.lastRequestAt + 1;
        claims.push(next);

        return { state: { ...state, lastRequestAt: next }, result: null };
      });

    await Promise.all([claim(first), claim(second), claim(first), claim(second)]);

    expect(claims.sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect((await first.read(HOST)).lastRequestAt).toBe(4);
  });

  it('falls back to memory instead of failing when the directory is unusable', async () => {
    // A plain file where the store wants its directory: mkdir fails, pacing
    // keeps working process-locally instead of breaking every fetch.
    const blocked = path.join(stateDir, 'blocked');
    await writeFile(blocked, 'x');

    const store = new FileBucketStore(path.join(blocked, 'nested'));
    await store.update(HOST, (state) => ({ state: { ...state, cooldownUntil: 42 }, result: null }));

    expect((await store.read(HOST)).cooldownUntil).toBe(42);
  });
});

describe('RateLimitGate pacing across processes', () => {
  // Regression: the API and the worker each paced 65s on their own, so the pair
  // spent the anonymous budget twice and Reddit answered 429 to both.
  it('shares one gap between two gates over the same store', async () => {
    const store = new MemoryBucketStore();
    const api = new RateLimitGate(store, { gapScale: 1 });
    const worker = new RateLimitGate(store, { gapScale: 1 });
    const url = 'https://pacer.test/list.rss';
    const startedAt = Date.now();

    await api.schedule(url, async () => 'api');
    const waitedMs = await worker.schedule(url, async () => Date.now() - startedAt);

    // DEFAULT_POLICY for this host is a 1s serial gap.
    expect(waitedMs).toBeGreaterThanOrEqual(900);
  });

  it('keeps a missing subreddit from cooling down the shared Reddit bucket', async () => {
    const store = new MemoryBucketStore();
    const gate = new RateLimitGate(store, { gapScale: 0 });
    const url = `https://${HOST}/r/missing/new.rss`;
    const error = new HttpFetchError(url, 404, new Headers());

    await expect(
      gate.schedule(url, async () => {
        throw error;
      }),
    ).rejects.toBe(error);

    expect(await store.read(HOST)).toMatchObject({ cooldownUntil: 0, consecutiveBlocks: 0 });
    await expect(gate.schedule(`https://${HOST}/r/node/new.rss`, async () => 'ok')).resolves.toBe('ok');
  });

  it('does not turn a busy local browser into a Reddit host cooldown', async () => {
    const store = new MemoryBucketStore();
    const gate = new RateLimitGate(store, { gapScale: 0 });
    const url = `https://${HOST}/r/node/new/`;
    const busy = new RateLimitedError(url, 5000);

    await expect(gate.schedule(url, async () => { throw busy; })).rejects.toBe(busy);

    expect(await store.read(HOST)).toMatchObject({ cooldownUntil: 0, consecutiveBlocks: 0 });
  });

  it('takes the server reset window from a 429 instead of the adaptive ban', async () => {
    const store = new MemoryBucketStore();
    const gate = new RateLimitGate(store, { gapScale: 0 });
    const url = `https://${HOST}/comments/abc/.rss`;
    const error = new HttpFetchError(url, 429, new Headers({ 'x-ratelimit-reset': '7' }));

    await expect(
      gate.schedule(url, async () => {
        throw error;
      }),
    ).rejects.toBe(error);

    const state = await store.read(HOST);
    const cooldownMs = state.cooldownUntil - Date.now();

    // 7s window + 0.5s guard, not the 5-minute adaptive escalation.
    expect(cooldownMs).toBeLessThanOrEqual(8_000);
    expect(cooldownMs).toBeGreaterThan(5_000);
    expect(state.consecutiveBlocks).toBe(1);
  });

  it('records a window from a served-but-exhausted response without counting a block', async () => {
    const store = new MemoryBucketStore();
    const gate = new RateLimitGate(store, { gapScale: 0 });
    const url = `https://${HOST}/comments/abc/.rss`;

    await gate.schedule(url, async () => 'ok');
    await gate.reportWindow(url, 53_000);

    const state = await store.read(HOST);
    expect(state.cooldownUntil - Date.now()).toBeGreaterThan(50_000);
    expect(state.consecutiveBlocks).toBe(0);
  });
});
