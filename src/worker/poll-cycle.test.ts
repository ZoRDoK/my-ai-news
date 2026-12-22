import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SourceConfig } from '../db/schema';
import type { RefreshResult } from '../fetchers/types';
import { sourcesRoute } from '../server/routes/sources';

const { attempt, pollError, refresh, readDue, notifyReady } = vi.hoisted(() => ({
  attempt: vi.fn(), pollError: vi.fn(), refresh: vi.fn(), readDue: vi.fn(), notifyReady: vi.fn(),
}));
const now = new Date('2026-11-01T10:00:00Z');
type TestSource = Pick<SourceConfig, 'id' | 'sourceKey' | 'type' | 'enabled' | 'refreshIntervalMinutes' | 'nextRunAt'> & { scheduleVersion: string };
const x: TestSource = {
  id: 2, sourceKey: 'x-fixture', type: 'x_rss', enabled: true, refreshIntervalMinutes: 30, nextRunAt: now, scheduleVersion: '10',
};
const ordinary: TestSource = { ...x, id: 1, sourceKey: 'ordinary', type: 'github_trends' };
let due: (typeof x)[];
let stored: typeof x;
const writeSchedule = vi.fn();
const writeHistory = vi.fn();
const dialect = new PgDialect();

vi.mock('../db/client', () => {
  const db = {
    select: (fields?: { scheduleVersion?: SQL }) => ({ from: (table: Parameters<typeof getTableName>[0]) => ({
      where: () => getTableName(table) === 'source_configs' ? { orderBy: async () => {
        await readDue();
        const version = fields?.scheduleVersion;
        const selectsVersion = version && dialect.sqlToQuery(version).sql === '"source_configs".xmin::text';
        return due.map((source) => ({ ...source, scheduleVersion: selectsVersion ? source.scheduleVersion : undefined }));
      } } : [],
    }) }),
    insert: () => ({ values: ({ sourceConfigId }: { sourceConfigId: number }) => ({ onConflictDoUpdate: () => attempt(sourceConfigId) }) }),
    update: (table: Parameters<typeof getTableName>[0]) => ({ set: (values: Partial<typeof x>) => ({ where: (filter: SQL) => {
      if (getTableName(table) === 'source_refresh_state') {
        writeHistory(values);
        return;
      }

      const { sql, params } = dialect.sqlToQuery(filter);
      if (sql.includes('"source_configs"."source_key"')) {
        stored = { ...stored, ...values, scheduleVersion: String(Number(stored.scheduleVersion) + 1) };
        return { returning: async () => [stored] };
      }

      writeSchedule(values, sql, params);
      if (!sql.includes('.xmin') || params.includes(stored.scheduleVersion)) stored = { ...stored, ...values };
    } }) }),
    transaction: async (run: (tx: unknown) => Promise<void>) => run(db),
  };
  return { db, pool: { end: async () => {} } };
});
vi.mock('./lock', () => ({ tryAcquireLockClient: async () => ({ on: vi.fn(), release: vi.fn() }) }));
vi.mock('./notify-ready', () => ({ notifyWorkerReady: notifyReady }));
vi.mock('../config/sources', () => ({
  sourceDefinitions: [{ sourceKey: 'x-fixture', refreshIntervalMinutes: 30 }],
  syncSourceConfigs: vi.fn(),
}));
vi.mock('../fetchers/networkGate', () => ({ networkGate: { available: async () => true } }));
vi.mock('./source-refresh', () => ({ isSourceIdle: () => true, refreshWithDeadline: refresh }));
vi.mock('../logger', () => ({ createLogger: () => ({ info: vi.fn(), error: pollError }) }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(now);
  stored = { ...x };
  due = [x];
});
afterEach(() => vi.useRealTimers());

function runWorker() {
  const signals = vi.spyOn(process, 'on');
  const worker = import('./index');

  return async (release?: () => void): Promise<void> => {
    // Invoke only this worker's callback; don't send a signal to Vitest.
    for (const [name, handler] of signals.mock.calls) {
      if (name === 'SIGTERM') handler(name);
      if (name === 'SIGINT' || name === 'SIGTERM') process.off(name, handler);
    }
    release?.();
    try {
      await worker;
    } finally {
      signals.mockRestore();
    }
  };
}

async function patchSchedule(body: { enabled?: boolean; refreshIntervalMinutes?: number }): Promise<string | null> {
  const response = await sourcesRoute.request('/x-fixture', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  const result = await response.json();
  return result.source.nextRunAt;
}

it('notifies readiness after reading the schedule even when no sources are due', async () => {
  due = [];
  const stop = runWorker();
  try {
    await vi.waitFor(() => expect(notifyReady).toHaveBeenCalledTimes(1));
    expect(readDue).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  } finally {
    await stop();
  }
});

it('does not notify readiness when the first schedule read fails', async () => {
  const unavailable = new Error('schedule unavailable');
  readDue.mockRejectedValue(unavailable);
  const stop = runWorker();
  try {
    await vi.waitFor(() => expect(pollError).toHaveBeenCalledWith({ err: unavailable }, 'poll cycle failed'));
    expect(notifyReady).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  } finally {
    await stop();
  }
});

it('does not record a source failure if saving successful refresh state fails', async () => {
  const unavailable = new Error('could not record success');
  refresh.mockResolvedValueOnce({ count: 5 });
  writeHistory.mockImplementationOnce(() => { throw unavailable; });
  const stop = runWorker();
  try {
    await vi.waitFor(() => expect(pollError).toHaveBeenCalledExactlyOnceWith({ err: unavailable }, 'poll cycle failed'));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(writeHistory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ lastError: null, failureCount: 0 }));
    expect(writeSchedule).not.toHaveBeenCalled();
  } finally {
    await stop();
  }
});

it('reports a failed poll only after the sibling X lane settles', async () => {
  const first = new Error('ordinary markAttempt failed');
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  due = [ordinary, x];
  attempt.mockImplementation(async (id: number) => {
    if (id === 1) throw first;
    await held;
    throw new Error('X markAttempt failed');
  });

  const stop = runWorker();
  try {
    await vi.waitFor(() => expect(attempt).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(0);
    expect(pollError).not.toHaveBeenCalled();
  } finally {
    await stop(release);
  }
  expect(pollError).toHaveBeenCalledExactlyOnceWith({ err: first }, 'poll cycle failed');
});

it.each(['success', 'failure', 'gate'] as const)('%s does not replace a newer PATCH schedule', async (outcome) => {
  const { RateLimitedError } = await import('../fetchers/rateLimit');
  let succeed!: (result: RefreshResult) => void;
  let fail!: (error: Error) => void;
  const held = new Promise<RefreshResult>((resolve, reject) => {
    succeed = resolve;
    fail = reject;
  });
  refresh.mockReturnValueOnce(held);
  const stop = runWorker();

  try {
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    vi.setSystemTime(now);

    let nextRunAt: string | null;
    if (outcome === 'failure') {
      expect(await patchSchedule({ enabled: false })).toBeNull();
      nextRunAt = await patchSchedule({ enabled: true });
      expect(nextRunAt).toBe(x.nextRunAt?.toISOString());
      expect(stored).toMatchObject({ enabled: x.enabled, refreshIntervalMinutes: x.refreshIntervalMinutes });
    } else {
      nextRunAt = await patchSchedule({ refreshIntervalMinutes: 5 });
    }

    if (outcome === 'success') succeed({ count: 1 });
    if (outcome === 'failure') fail(new Error('parse failed'));
    if (outcome === 'gate') fail(new RateLimitedError('https://fixture.invalid/', 180_000));

    await vi.waitFor(() => expect(writeSchedule).toHaveBeenCalledTimes(1));
    expect(stored.nextRunAt?.toISOString()).toBe(nextRunAt);
    expect(writeSchedule).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('"source_configs".xmin'), expect.arrayContaining([x.scheduleVersion]));
    if (outcome === 'success') expect(writeHistory).toHaveBeenCalledWith(expect.objectContaining({ lastSuccessAt: expect.any(Date), failureCount: 0 }));
    if (outcome === 'failure') expect(writeHistory).toHaveBeenCalledWith(expect.objectContaining({ lastError: 'parse failed', failureCount: 1 }));
    if (outcome === 'gate') expect(writeHistory).not.toHaveBeenCalled();
  } finally {
    await stop(() => succeed({ count: 0 }));
  }
});

it('keeps processing the X lane after a per-channel gate deferral', async () => {
  const { RateLimitedError } = await import('../fetchers/rateLimit');
  const next = { ...x, id: 3, sourceKey: 'x-next' };
  due = [x, next];
  refresh
    .mockRejectedValueOnce(new RateLimitedError('https://fixture.invalid/', 180_000))
    .mockResolvedValueOnce({ count: 1 });
  const stop = runWorker();

  try {
    await vi.waitFor(() => expect(writeSchedule).toHaveBeenCalledTimes(2));
    expect(refresh.mock.calls.map(([source]) => source.sourceKey)).toEqual(['x-fixture', 'x-next']);
    expect(writeHistory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ lastSuccessAt: expect.any(Date) }));
  } finally {
    await stop();
  }
});

it('reschedules an unchanged source whose original nextRunAt was null', async () => {
  const source = { ...x, nextRunAt: null };
  due = [source];
  stored = { ...source };
  refresh.mockResolvedValueOnce({ count: 1 });
  const stop = runWorker();

  try {
    await vi.waitFor(() => expect(writeSchedule).toHaveBeenCalledTimes(1));
    expect(stored.nextRunAt).toEqual(expect.any(Date));
    expect(writeSchedule).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('"source_configs"."next_run_at" is null'), expect.anything());
  } finally {
    await stop();
  }
});
