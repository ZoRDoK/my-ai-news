import type { PoolClient } from 'pg';
import { and, asc, eq, getTableColumns, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { db, pool } from '../db/client';
import { feedItems, sourceConfigs, sourceRefreshState, SourceConfig } from '../db/schema';
import { syncSourceConfigs } from '../config/sources';
import { fetcherConfig } from '../fetchers/config';
import { RateLimitedError } from '../fetchers/rateLimit';
import { networkGate } from '../fetchers/networkGate';
import type { RefreshResult } from '../fetchers/types';
import { createLogger } from '../logger';
import { tryAcquireLockClient } from './lock';
import { notifyWorkerReady } from './notify-ready';
import { scheduleFailureAfter } from './retryPolicy';
import { isSourceIdle, refreshWithDeadline } from './source-refresh';

const logger = createLogger('worker');

const pollIntervalMs = fetcherConfig.workerPollIntervalMs;
const maxConcurrency = fetcherConfig.workerMaxConcurrency;

/** Wakers of every sleep currently in flight. A shutdown signal resolves them
 *  so the 30s poll wait (or a retry backoff) cannot hold the unit open until
 *  systemd's TimeoutStopSec SIGKILLs it. */
const wakeOnShutdown = new Set<() => void>();

/** Sleeps, but resolves immediately when a shutdown signal arrives. */
function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const waker = () => {
      clearTimeout(timer);
      wakeOnShutdown.delete(waker);
      resolve();
    };
    const timer = setTimeout(waker, ms);
    wakeOnShutdown.add(waker);
  });
}

function nextRunFromInterval(minutes: number) {
  return new Date(Date.now() + minutes * 60_000);
}

let workerLockClient: PoolClient | null = null;

type ScheduledSource = SourceConfig & { scheduleVersion: string };
const scheduleVersion = sql<string>`${sourceConfigs}.xmin::text`;

function unchangedSchedule(source: ScheduledSource) {
  // The tuple version also detects disable → enable within the same millisecond.
  return and(
    eq(sourceConfigs.id, source.id),
    eq(sourceConfigs.enabled, true),
    eq(sourceConfigs.refreshIntervalMinutes, source.refreshIntervalMinutes),
    source.nextRunAt === null ? isNull(sourceConfigs.nextRunAt) : eq(sourceConfigs.nextRunAt, source.nextRunAt),
    eq(scheduleVersion, source.scheduleVersion),
  );
}

async function markAttempt(source: SourceConfig) {
  const now = new Date();
  await db
    .insert(sourceRefreshState)
    .values({ sourceConfigId: source.id, lastAttemptAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: sourceRefreshState.sourceConfigId,
      set: { lastAttemptAt: now, updatedAt: now },
    });
}

/** Stable position of a source among its enabled same-type peers (alphabetical
 *  by sourceKey), so markSuccess can stagger their nextRunAt and keep them from
 *  all coming due in one poll cycle. Exception: x_rss sources share one mirror
 *  host and are refreshed as a single serial pass (see runDueSources), so they
 *  deliberately get NO stagger — one shared next-run time for the whole feed.
 *  Bursts against other rate-limited hosts are still spread out. */
async function sameTypeIndex(source: SourceConfig): Promise<{ index: number; total: number }> {
  if (source.type === 'x_rss') return { index: 0, total: 1 };
  const rows = await db
    .select({ sourceKey: sourceConfigs.sourceKey })
    .from(sourceConfigs)
    .where(and(eq(sourceConfigs.type, source.type), eq(sourceConfigs.enabled, true)))
    .orderBy(asc(sourceConfigs.sourceKey));
  const index = rows.findIndex((r) => r.sourceKey === source.sourceKey);
  return { index, total: rows.length };
}

async function markSuccess(source: ScheduledSource, startedAt: number) {
  const now = new Date();
  const { index, total } = await sameTypeIndex(source);
  const staggerMs = index >= 0 && total > 1
    ? Math.floor((index / total) * source.refreshIntervalMinutes) * 60_000
    : 0;
  await db.transaction(async (tx) => {
    await tx
      .update(sourceRefreshState)
      .set({
        lastSuccessAt: now,
        lastError: null,
        lastDurationMs: Date.now() - startedAt,
        failureCount: 0,
        updatedAt: now,
      })
      .where(eq(sourceRefreshState.sourceConfigId, source.id));

    await tx
      .update(sourceConfigs)
      .set({
        nextRunAt: new Date(now.getTime() + source.refreshIntervalMinutes * 60_000 + staggerMs),
        updatedAt: now,
      })
      .where(unchangedSchedule(source));
  });
}

async function markFailure(source: ScheduledSource, startedAt: number, error: Error) {
  const now = new Date();
  const [state] = await db
    .select({ failureCount: sourceRefreshState.failureCount })
    .from(sourceRefreshState)
    .where(eq(sourceRefreshState.sourceConfigId, source.id));
  // Flaky connectivity is not a source failure: scheduleFailureAfter retries
  // such errors quickly without stacking the failure counter (see retryPolicy).
  const { failureCount, nextRunAt } = scheduleFailureAfter(state?.failureCount ?? 0, error);

  await db.transaction(async (tx) => {
    await tx
      .update(sourceRefreshState)
      .set({
        lastError: error.message,
        lastDurationMs: Date.now() - startedAt,
        failureCount,
        updatedAt: now,
      })
      .where(eq(sourceRefreshState.sourceConfigId, source.id));

    await tx
      .update(sourceConfigs)
      .set({ nextRunAt, updatedAt: now })
      .where(unchangedSchedule(source));
  });
}

/** The gate refused without touching the network — the host bucket is
 *  cooling down (e.g. a Reddit channel queued behind the 65s serial gap).
 *  That is normal queueing, not a source failure: reschedule shortly past
 *  the cooldown and keep lastError/failureCount untouched (an 8h backoff for
 *  a phantom refusal is how the 2026-08-26 starvation incident snowballed). */
async function deferGateBusy(source: ScheduledSource, error: RateLimitedError): Promise<void> {
  const retryAt = new Date(Date.now() + error.remainingMs + 5_000);
  await db
    .update(sourceConfigs)
    .set({ nextRunAt: retryAt, updatedAt: new Date() })
    .where(unchangedSchedule(source));
  logger.info(
    { sourceKey: source.sourceKey, remainingMs: error.remainingMs, retryAt },
    'source refresh deferred: rate-limit gate busy',
  );
}

async function dueSources(): Promise<ScheduledSource[]> {
  const now = new Date();
  return db
    .select({ ...getTableColumns(sourceConfigs), scheduleVersion })
    .from(sourceConfigs)
    .where(and(
      eq(sourceConfigs.enabled, true),
      or(isNull(sourceConfigs.nextRunAt), lte(sourceConfigs.nextRunAt, now)),
    ))
    .orderBy(asc(sourceConfigs.nextRunAt));
}

async function processOneSource(source: ScheduledSource): Promise<void> {
  const startedAt = Date.now();
  await markAttempt(source);

  let result: RefreshResult;
  try {
    result = await refreshWithDeadline(source, sleep, () => shuttingDown);
  } catch (error) {
    if (error instanceof RateLimitedError) {
      await deferGateBusy(source, error);
    } else {
      const err = error instanceof Error ? error : new Error(String(error));
      await markFailure(source, startedAt, err);
      logger.error({ err, sourceKey: source.sourceKey }, 'source refresh failed');
    }
    return;
  }

  await markSuccess(source, startedAt);
  logger.info(`refreshed ${source.sourceKey}: ${result.count} items`);
}

async function runDueSources(sources: ScheduledSource[]) {
  if (sources.length > 0) {
    logger.info(`cycle: ${sources.length} due (${sources.map((s) => s.sourceKey).join(", ")})`);
  }

  // Keep X serial in its own lane; the gate paces shared mirror hosts.
  const xSources = sources.filter((s) => s.type === 'x_rss');
  const parallel = sources.filter((s) => s.type !== 'x_rss');

  // Most-stale-first ordering for the X pass: the channel whose data is
  // oldest gets the single request slot first.
  const xStaleness = new Map<number, number>();
  if (xSources.length > 1) {
    const ids = xSources.map((s) => s.id);
    const rows = await db
      .select({ sourceConfigId: sourceRefreshState.sourceConfigId, lastSuccessAt: sourceRefreshState.lastSuccessAt })
      .from(sourceRefreshState)
      .where(inArray(sourceRefreshState.sourceConfigId, ids));
    for (const s of xSources) {
      const row = rows.find((r) => r.sourceConfigId === s.id);
      xStaleness.set(s.id, row?.lastSuccessAt ? Date.now() - new Date(row.lastSuccessAt).getTime() : Number.MAX_SAFE_INTEGER);
    }
  }

  let nextIndex = 0;

  // Work-stealing workers avoid batch barriers: when a fast source finishes it
  // immediately takes the next due source instead of waiting for a slow peer.
  const workers = Array.from(
    { length: Math.min(maxConcurrency, parallel.length) },
    async () => {
      while (nextIndex < parallel.length && !shuttingDown) {
        const source = parallel[nextIndex];
        nextIndex += 1;
        await processOneSource(source);
      }
    },
  );

  // A deferred channel doesn't rule out the profile or mirrors of its peers.
  const xPass = (async () => {
    const ordered = [...xSources].sort((a, b) => {
      const sa = xStaleness.get(a.id) ?? 0;
      const sb = xStaleness.get(b.id) ?? 0;
      return sb - sa;
    });
    for (const source of ordered) {
      // Shutdown drops the rest of the X pass too; the channels stay due and
      // are picked up on the next start.
      if (shuttingDown) break;
      await processOneSource(source);
    }
  })();

  // A failed DB write in one lane must not start another poll over its still-running peers.
  const lanes = await Promise.allSettled([...workers, xPass]);
  const failure = lanes.find((lane) => lane.status === 'rejected');
  if (failure) throw failure.reason;
}

async function acquireLock(): Promise<PoolClient | null> {
  const attempts = 12;
  const delayMs = 5_000;
  for (let attempt = 1; attempt <= attempts && !shuttingDown; attempt += 1) {
    try {
      const client = await tryAcquireLockClient();
      if (client) return client;
    } catch (error) {
      logger.error(
        { err: error, attempt, attempts },
        'lock acquire failed',
      );
    }
    if (attempt < attempts) await sleep(delayMs);
  }
  return null;
}

/** True once the checked-out lock client hit a connection error. A checked-out
 *  pg client emits connection loss on the Client itself — with no listener
 *  Node treats it as an unhandled 'error' event and crashes the process
 *  (exactly the 2026-09-05 worker crash). Instead: log, drop the dead client
 *  (PG releases the advisory lock with its session) and re-acquire from the
 *  main loop. */
let lockLost = false;

function watchLockClient(client: PoolClient) {
  workerLockClient = client;
  client.on('error', (err: Error) => {
    logger.error({ err }, 'lock connection lost — will re-acquire');
    workerLockClient = null;
    lockLost = true;
    client.release(true);
  });
}

function releaseLock(): void {
  // Closing the marked session releases the advisory lock without ever
  // returning that session to the pool as an ordinary client.
  workerLockClient?.release(true);
  workerLockClient = null;
}

let shuttingDown = false;

/** Grace between SIGTERM and a forced exit. In-flight work cannot be cut short:
 *  a Reddit request queued behind the pacing gap waits up to 195s, over the
 *  unit's TimeoutStopSec=30. Sources interrupted by the exit stay due, and PG
 *  drops the advisory lock with the connection. */
const shutdownGraceMs = 10_000;

/** Single shutdown path for SIGINT/SIGTERM: stop taking new work and resolve
 *  pending sleeps so the loop can finish the in-flight sources and exit. */
function requestShutdown(signal: string): void {
  if (shuttingDown) return;
  logger.info(`received ${signal}; shutting down`);
  shuttingDown = true;
  for (const wake of [...wakeOnShutdown]) wake();
  setTimeout(() => {
    logger.warn(`graceful shutdown did not finish in ${shutdownGraceMs}ms; exiting`);
    process.exit(0);
  }, shutdownGraceMs).unref();
}

process.on('SIGINT', () => requestShutdown('SIGINT'));
process.on('SIGTERM', () => requestShutdown('SIGTERM'));

try {
  const lockClient = await acquireLock();
  if (!lockClient && !shuttingDown) {
    // Exit non-zero so concurrently (kill-others) tears the unit down and
    // systemd restarts it — exiting 0 here is how the worker silently went
    // missing for a day on 2026-09-05.
    logger.error('could not acquire the worker lock, exiting');
    process.exitCode = 1;
    shuttingDown = true;
  } else if (lockClient) {
    watchLockClient(lockClient);
  }

  if (!shuttingDown) {
    await syncSourceConfigs();
    logger.info(`started, polling every ${pollIntervalMs / 1000}s`);
  }

  // Network circuit breaker: with due sources pending, probe a plain
  // always-on site first; while it is unreachable, skip the whole cycle
  // instead of burning every fetch on DNS/timeout errors (which would also
  // stack failure backoffs that keep sources stale after the network
  // returns). State transitions are logged once, not per cycle.
  let networkWasDown = false;

  // Lock heartbeat: keeps the holder session's state_change fresh (so peers
  // can tell a live worker from a NAT-frozen orphan) and keeps NAT/stateful
  // firewalls from freezing the lock TCP session in the first place. Runs on
  // a timer so a long refresh pass never starves it.
  const lockHeartbeat = setInterval(() => {
    const client = workerLockClient;
    if (!client) return;
    client.query('SELECT 1').catch((err: unknown) => {
      // Connection loss — the 'error' listener on the client (watchLockClient)
      // flags lockLost and the main loop re-acquires. Log for the journal so
      // the heartbeat gap is visible even before the listener fires.
      logger.debug({ err }, 'lock heartbeat query failed');
    });
  }, 30_000);
  lockHeartbeat.unref();

  let ready = false;
  while (!shuttingDown) {
    try {
      if (lockLost) {
        const client = await acquireLock();
        if (!client) {
          // Shutdown raced the re-acquire: exit cleanly, someone else will
          // take the lock.
          if (shuttingDown) break;
          // Someone else holds the lock after our connection dropped — a
          // live second worker must win; quit non-zero so the unit restarts
          // cleanly instead of two lock-less workers racing.
          logger.error('could not re-acquire the worker lock, exiting');
          process.exitCode = 1;
          shuttingDown = true;
          break;
        }
        watchLockClient(client);
        lockLost = false;
        logger.info('worker lock re-acquired');
      }
      const due = (await dueSources()).filter(isSourceIdle);
      if (!ready && !shuttingDown && !lockLost) {
        await notifyWorkerReady();
        ready = true;
      }
      if (due.length > 0) {
        if (await networkGate.available()) {
          if (networkWasDown) {
            logger.info('network is back — resuming refresh cycles');
            networkWasDown = false;
          }
          await runDueSources(due);
        } else if (!networkWasDown) {
          logger.warn(`network unreachable (probe ${networkGate.probeUrl} failed) — refresh paused`);
          networkWasDown = true;
        }
      }
    } catch (error) {
      // A transient error here (e.g. the DB query in dueSources() failing on a
      // brief connection blip) must not kill the worker — log and retry next
      // cycle. Per-source failures are already swallowed by processOneSource.
      logger.error({ err: error }, 'poll cycle failed');
    }
    if (!shuttingDown) await sleep(pollIntervalMs);
  }
  clearInterval(lockHeartbeat);
} catch (error) {
  // Boot failures (DB unreachable, syncSourceConfigs) would otherwise surface
  // as a bare unhandled rejection; label them and exit non-zero for systemd.
  logger.error({ err: error }, 'worker startup failed; exiting');
  process.exitCode = 1;
} finally {
  releaseLock();
  await pool.end();
}
