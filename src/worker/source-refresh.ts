import type { SourceConfig } from '../db/schema';
import { sourceRefreshers } from '../fetchers';
import { fetcherConfig } from '../fetchers/config';
import type { RefreshResult } from '../fetchers/types';
import { createLogger } from '../logger';
import { shouldRetryImmediately } from './retryPolicy';

const logger = createLogger('worker');
const running = new Set<number>();
const maxImmediateAttempts = 3;

export function isSourceIdle(source: SourceConfig): boolean {
  return !running.has(source.id);
}

type Sleep = (ms: number) => Promise<void>;

async function refreshWithRetry(source: SourceConfig, sleep: Sleep, stopRetrying: () => boolean): Promise<RefreshResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await sourceRefreshers[source.type].refresh(source);
    } catch (error) {
      if (attempt === maxImmediateAttempts || stopRetrying() || !shouldRetryImmediately(error)) throw error;

      logger.warn({ err: error, sourceKey: source.sourceKey, attempt }, 'refresh attempt failed; retrying');
      await sleep(1000 * attempt ** 2);
      if (stopRetrying()) throw error;
    }
  }
}

export function refreshWithDeadline(source: SourceConfig, sleep: Sleep, isStopping: () => boolean): Promise<RefreshResult> {
  const ms = fetcherConfig.sourceMaxDurationMs;
  const deadline = performance.now() + ms;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`Source ${source.sourceKey} exceeded max duration ${ms}ms`));
    }, ms);
  });

  running.add(source.id);
  // The timeout ends the worker's wait, not the fetcher's writes.
  const stopRetrying = () => isStopping() || timedOut || performance.now() >= deadline;
  const work = refreshWithRetry(source, sleep, stopRetrying).finally(() => {
    clearTimeout(timer);
    running.delete(source.id);
  });
  return Promise.race([work, timeout]);
}
