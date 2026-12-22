import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpFetchError } from '../fetchers/http';
import { RateLimitedError } from '../fetchers/rateLimit';
import {
  isBlockedError,
  isNetworkError,
  NETWORK_RETRY_DELAY_MS,
  scheduleFailureAfter,
  shouldRetryImmediately,
} from './retryPolicy';

const NOW = new Date('2026-09-30T10:00:00.000Z');

afterEach(() => vi.useRealTimers());

describe('isNetworkError', () => {
  it.each([
    'getaddrinfo ENOTFOUND nitter.kareem.one',
    'connect ECONNREFUSED 127.0.0.1:9222',
    'read ECONNRESET',
    'GET https://nitter.jaydenha.uk/exampleuser/rss timed out after 20000ms',
    'socket hang up',
    'fetch failed',
    'GET https://rss.xcancel.com/exampleuser/rss failed: 0',
    'curl exited 28 without status trailer: curl: (28) Operation timed out',
    'Source x-exampleuser exceeded max duration 900000ms',
  ])('classifies %s as a network error', (message) => {
    expect(isNetworkError(new Error(message))).toBe(true);
  });

  it.each([
    'GET https://nitter.kareem.one/exampleuser/rss failed: 502',
    'GET https://www.reddit.com/r/x/new.rss failed: 429',
    'X RSS candidates all failed: https://a: response is not RSS',
    'model catalog page returned no cards (layout changed)',
  ])('does not classify %s as a network error', (message) => {
    expect(isNetworkError(new Error(message))).toBe(false);
  });

  it('ignores non-Error values', () => {
    expect(isNetworkError('read ECONNRESET')).toBe(false);
  });
});

describe('isBlockedError', () => {
  it('recognises rate limits, blocks and whitelist stubs', () => {
    expect(isBlockedError(new Error('GET https://a failed: 429'))).toBe(true);
    expect(isBlockedError(new Error('GET https://a failed: 403'))).toBe(true);
    expect(isBlockedError(new Error('reader UA not whitelisted'))).toBe(true);
    expect(isBlockedError(new Error('GET https://a failed: 502'))).toBe(false);
  });
});

describe('shouldRetryImmediately', () => {
  it('records a 404 as a source failure without immediately spending another host slot', () => {
    const url = 'https://www.reddit.com/r/missing/new.rss';
    const missing = new HttpFetchError(url, 404, new Headers());

    expect(shouldRetryImmediately(missing)).toBe(false);
    expect(isBlockedError(missing)).toBe(false);
    expect(shouldRetryImmediately(new HttpFetchError(url, 502, new Headers()))).toBe(true);
    expect(shouldRetryImmediately(new RateLimitedError(url, 60_000))).toBe(false);
  });
});

describe('scheduleFailureAfter', () => {
  it('retries a network failure quickly without touching the failure counter', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { failureCount, nextRunAt } = scheduleFailureAfter(3, new Error('getaddrinfo ENOTFOUND example.com'));
    expect(failureCount).toBe(3);
    expect(nextRunAt.getTime()).toBe(NOW.getTime() + NETWORK_RETRY_DELAY_MS);
  });

  it('escalates a generic failure and doubles the wait', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const first = scheduleFailureAfter(0, new Error('response is not RSS'));
    expect(first.failureCount).toBe(1);
    expect(first.nextRunAt.getTime()).toBe(NOW.getTime() + 10 * 60_000);

    const second = scheduleFailureAfter(1, new Error('response is not RSS'));
    expect(second.failureCount).toBe(2);
    expect(second.nextRunAt.getTime()).toBe(NOW.getTime() + 20 * 60_000);
  });

  it('caps block cooldowns at 60 minutes regardless of the counter', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    expect(scheduleFailureAfter(0, new Error('GET https://x failed: 429')).nextRunAt.getTime())
      .toBe(NOW.getTime() + 60 * 60_000);
    expect(scheduleFailureAfter(2, new Error('GET https://x failed: 403')).nextRunAt.getTime())
      .toBe(NOW.getTime() + 60 * 60_000);
    expect(scheduleFailureAfter(9, new Error('reader UA not whitelisted')).nextRunAt.getTime())
      .toBe(NOW.getTime() + 60 * 60_000);
  });

  it('caps generic backoff at 40 minutes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    expect(scheduleFailureAfter(5, new Error('response is not RSS')).nextRunAt.getTime())
      .toBe(NOW.getTime() + 40 * 60_000);
  });

  it('treats a gate RateLimitedError as a block', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { nextRunAt } = scheduleFailureAfter(0, new RateLimitedError('https://a', 30_000));
    expect(nextRunAt.getTime()).toBe(NOW.getTime() + 60 * 60_000);
  });
});
