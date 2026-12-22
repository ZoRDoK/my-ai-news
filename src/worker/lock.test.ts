import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tryAcquireLockClient } from './lock';

const client = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn() }));
vi.mock('../db/client', () => ({ pool: { connect: async () => client } }));

beforeEach(() => vi.resetAllMocks());

describe('dedicated worker lock connection', () => {
  it('marks only the acquired connection and keeps it checked out', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ locked: true }] });

    expect(await tryAcquireLockClient()).toBe(client);
    expect(client.query).toHaveBeenCalledTimes(2);
    expect(client.query).toHaveBeenNthCalledWith(2, expect.stringContaining('application_name'), ['ai-news-worker-lock']);
    expect(client.release).not.toHaveBeenCalled();
  });

  it('destroys the connection if marking the acquired lock fails', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ locked: true }] }).mockRejectedValueOnce(new Error('set_config'));

    await expect(tryAcquireLockClient()).rejects.toThrow('set_config');
    expect(client.query).toHaveBeenCalledTimes(2);
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it('runs the one-statement sweep only on a confirmed refusal', async () => {
    client.query.mockResolvedValueOnce({ rows: [{ locked: false }] }).mockResolvedValueOnce({ rows: [] });

    expect(await tryAcquireLockClient()).toBeNull();
    expect(client.query).toHaveBeenCalledTimes(2);
    expect(client.query).toHaveBeenNthCalledWith(2, expect.stringContaining('pg_terminate_backend'), [42, 'ai-news-worker-lock']);
    expect(client.release).toHaveBeenCalledWith();
  });

  it.each(['query failed', 'no row'])('does not sweep on an unknown lock outcome: %s', async (failure) => {
    if (failure === 'query failed') client.query.mockRejectedValueOnce(new Error(failure));
    else client.query.mockResolvedValueOnce({ rows: [] });

    await expect(tryAcquireLockClient()).rejects.toThrow();
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.release).toHaveBeenCalledWith(true);
  });
});
