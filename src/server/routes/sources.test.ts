import { describe, expect, it, vi } from 'vitest';
import { INTERVAL_MAX_MINUTES, INTERVAL_MIN_MINUTES, parseSourcePatchPayload, sourcesRoute } from './sources';

const query = vi.hoisted(() => vi.fn());
vi.mock('../../db/client', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy');
  return { db: drizzle(query) };
});

describe('moveSource', () => {
  it.each([
    ['up', [2, 7, 9]],
    ['down', [7, 9, 2]],
  ] as const)('move-%s sends the entire new order in one update', async (direction, expected) => {
    query.mockReset()
      .mockResolvedValueOnce({ rows: [[2, 'reddit']] })
      .mockResolvedValueOnce({ rows: [[7], [2], [9]] })
      .mockResolvedValueOnce({ rows: [] });

    const response = await sourcesRoute.request(`/reddit-node/move-${direction}`, { method: 'POST' });

    expect(await response.json()).toEqual({ ok: true, moved: true });
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[2][1]).toContainEqual(expected);
  });
});

describe('parseSourcePatchPayload', () => {
  it('accepts an interval inside the allowed range', () => {
    expect(parseSourcePatchPayload({ refreshIntervalMinutes: 360 })).toEqual({
      ok: true,
      refreshIntervalMinutes: 360,
    });
  });

  it('accepts null as a reset-to-default request', () => {
    expect(parseSourcePatchPayload({ refreshIntervalMinutes: null })).toEqual({
      ok: true,
      refreshIntervalMinutes: null,
    });
  });

  it('rejects non-integer and non-number interval values', () => {
    expect(parseSourcePatchPayload({ refreshIntervalMinutes: 30.5 }).ok).toBe(false);
    expect(parseSourcePatchPayload({ refreshIntervalMinutes: '30' }).ok).toBe(false);
    expect(parseSourcePatchPayload({ refreshIntervalMinutes: true }).ok).toBe(false);
  });

  it('rejects interval values outside the min/max bounds', () => {
    expect(parseSourcePatchPayload({ refreshIntervalMinutes: INTERVAL_MIN_MINUTES - 1 }).ok).toBe(false);
    expect(parseSourcePatchPayload({ refreshIntervalMinutes: INTERVAL_MAX_MINUTES + 1 }).ok).toBe(false);
    // bounds themselves are valid
    expect(parseSourcePatchPayload({ refreshIntervalMinutes: INTERVAL_MIN_MINUTES }).ok).toBe(true);
    expect(parseSourcePatchPayload({ refreshIntervalMinutes: INTERVAL_MAX_MINUTES }).ok).toBe(true);
  });

  it('accepts an enabled-only patch', () => {
    expect(parseSourcePatchPayload({ enabled: false })).toEqual({ ok: true, enabled: false });
    expect(parseSourcePatchPayload({ enabled: true })).toEqual({ ok: true, enabled: true });
  });

  it('accepts enabled and interval together', () => {
    expect(parseSourcePatchPayload({ enabled: false, refreshIntervalMinutes: 60 })).toEqual({
      ok: true,
      enabled: false,
      refreshIntervalMinutes: 60,
    });
  });

  it('rejects a non-boolean enabled', () => {
    expect(parseSourcePatchPayload({ enabled: 'yes' }).ok).toBe(false);
    expect(parseSourcePatchPayload({ enabled: 1 }).ok).toBe(false);
    expect(parseSourcePatchPayload({ enabled: null }).ok).toBe(false);
  });

  it('rejects malformed bodies and empty patches', () => {
    expect(parseSourcePatchPayload({}).ok).toBe(false);
    expect(parseSourcePatchPayload(null).ok).toBe(false);
    expect(parseSourcePatchPayload('nope').ok).toBe(false);
  });
});
