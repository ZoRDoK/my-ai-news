import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceConfig } from '../db/schema';
import { fetcherConfig } from '../fetchers/config';
import { NETWORK_RETRY_DELAY_MS } from './retryPolicy';
import { isSourceIdle, refreshWithDeadline } from './source-refresh';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('../fetchers', () => ({
  sourceRefreshers: { x_rss: { refresh }, github_trends: { refresh } },
}));

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const notStopping = () => false;
const timeoutMs = fetcherConfig.sourceMaxDurationMs;
const github = { id: 1, sourceKey: 'github', type: 'github_trends' } as SourceConfig;
const x = { id: 2, sourceKey: 'x-news', type: 'x_rss' } as SourceConfig;

beforeEach(() => {
  vi.useFakeTimers();
  refresh.mockReset().mockResolvedValue({ count: 1 });
});
afterEach(() => vi.useRealTimers());

describe('source refresh deadline', () => {
  it.each([[github, x], [x, github]])('holds $0.sourceKey until its late rejection, not other sources', async (slow, other) => {
    let rejectSlow!: (reason: Error) => void;
    refresh.mockImplementationOnce(() => new Promise((_, reject) => { rejectSlow = reject; }));

    const overdue = expect(refreshWithDeadline(slow, sleep, notStopping)).rejects.toThrow('exceeded max duration');
    await vi.advanceTimersByTimeAsync(timeoutMs + NETWORK_RETRY_DELAY_MS);
    await overdue;

    const due = [{ ...slow }, other].filter(isSourceIdle);
    expect(due).toEqual([other]);
    await refreshWithDeadline(due[0], sleep, notStopping);

    rejectSlow(new Error('late transport error'));
    await vi.advanceTimersByTimeAsync(0);
    expect(isSourceIdle(slow)).toBe(true);
    await refreshWithDeadline(slow, sleep, notStopping);
    expect(refresh.mock.calls.map(([source]) => source.id)).toEqual([slow.id, other.id, slow.id]);
  });

  it('does not start a retry if its backoff crossed the deadline', async () => {
    refresh.mockImplementationOnce(async () => {
      await sleep(timeoutMs - 50);
      throw new Error('transient');
    });

    const overdue = expect(refreshWithDeadline(github, sleep, notStopping)).rejects.toThrow('exceeded max duration');
    await vi.advanceTimersByTimeAsync(timeoutMs + 1000);
    await overdue;
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(isSourceIdle(github)).toBe(true);
  });

  it('does not start new I/O when shutdown wakes a retry before its deadline', async () => {
    const error = new Error('transient');
    refresh.mockRejectedValueOnce(error);
    let stopping = false;
    let wake!: () => void;
    const backoff = () => new Promise<void>((resolve) => { wake = resolve; });
    const work = refreshWithDeadline(x, backoff, () => stopping);
    await vi.advanceTimersByTimeAsync(0);

    stopping = true;
    wake();
    await expect(work).rejects.toBe(error);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(isSourceIdle(x)).toBe(true);
  });

  it('still retries transient failures before the deadline', async () => {
    refresh.mockRejectedValueOnce(new Error('transient'));
    const work = refreshWithDeadline(x, sleep, notStopping);

    await vi.advanceTimersByTimeAsync(1000);
    await expect(work).resolves.toEqual({ count: 1 });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(isSourceIdle(x)).toBe(true);
  });
});
