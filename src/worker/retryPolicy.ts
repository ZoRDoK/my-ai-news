/** Retry/backoff policy for the worker's per-source refresh loop.
 *
 *  Kept pure and outside worker/index.ts on purpose: the entrypoint acquires
 *  the advisory DB lock at import time, so it cannot be loaded from a test. */

import { HttpFetchError } from '../fetchers/http';
import { RateLimitedError } from '../fetchers/rateLimit';

// Blocks (429/403/whitelist stub) mean the host is rate-limiting our IP;
// retrying soon only refreshes the ban window. Start long (30 min) and let
// the IP cool between attempts. Generic/transient failures still retry fast.
//
// The mirror usually resets its rate limit within an hour. Longer backoff
// would leave the feed stale after the endpoint recovers.
const BLOCK_BASE_MINUTES = 30;
const BLOCK_CAP_MINUTES = 60;
const GENERIC_BASE_MINUTES = 5;
const GENERIC_CAP_MINUTES = 480;

/** Flaky-connectivity retry. Deliberately short and outside failureCount:
 *  a bad-network window (2026-09-30 morning outage) must not stack into the
 *  source-level backoff and leave feeds stale long after the network is back. */
export const NETWORK_RETRY_DELAY_MS = 2 * 60_000;

/** True for errors that mean the host is actively blocking us — retrying
 *  immediately only makes the ban worse. */
export function isBlockedError(error: unknown): boolean {
  // RateLimitedError — the central rate-limit gate refused to touch the host
  // because the bucket is cooling down. No immediate retry, just back off.
  if (error instanceof RateLimitedError) return true;
  // 429/403 — HTTP rate-limit/block. "not yet whitelisted" / "reader UA not
  // whitelisted" — rss.xcancel.com returns a 200 stub body when it rate-limits
  // an IP/UA burst. Retrying immediately only feeds the burst (3 attempts × N
  // candidates = dozens of stubbed requests in seconds), so treat the stub
  // like a hard block and back off instead.
  return error instanceof Error && /\b(429|403|not yet whitelisted|reader UA not whitelisted)\b/i.test(error.message);
}

export function shouldRetryImmediately(error: unknown): boolean {
  if (error instanceof HttpFetchError && error.statusCode === 404) return false;
  return !isBlockedError(error);
}

/** Transport-level failure: DNS, connect/refuse, reset, timeout, TLS. The
 *  network path is the problem, not the source — the same source succeeds
 *  unchanged once connectivity returns. Matches raw Node errors as well as
 *  the HttpClient/curl wrappers' messages ("failed: 0" is curl's status
 *  trailer for a connection that never got an HTTP response). */
export function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|ENETDOWN|socket hang up|fetch failed|timed out|exceeded max duration|TLS|SSL|failed: 0\b|without status trailer/i.test(
    error.message,
  );
}

function nextRunFromBackoff(failureCount: number, isBlock: boolean): Date {
  const baseMinutes = isBlock ? BLOCK_BASE_MINUTES : GENERIC_BASE_MINUTES;
  const capMinutes = isBlock ? BLOCK_CAP_MINUTES : GENERIC_CAP_MINUTES;
  const backoffMinutes = Math.min(capMinutes, baseMinutes * 2 ** Math.min(failureCount, 3));
  return new Date(Date.now() + backoffMinutes * 60_000);
}

/** Decision after one failed source refresh: network failures retry quickly
 *  and leave the failure counter untouched; everything else escalates the
 *  existing source-level backoff. */
export function scheduleFailureAfter(
  previousFailureCount: number,
  error: unknown,
): { failureCount: number; nextRunAt: Date } {
  if (isNetworkError(error)) {
    return {
      failureCount: previousFailureCount,
      nextRunAt: new Date(Date.now() + NETWORK_RETRY_DELAY_MS),
    };
  }
  const failureCount = previousFailureCount + 1;
  return { failureCount, nextRunAt: nextRunFromBackoff(failureCount, isBlockedError(error)) };
}
