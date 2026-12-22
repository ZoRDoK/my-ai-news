import { readFileSync } from 'node:fs';
import type { PoolClient } from 'pg';
import { pool } from '../db/client';
import { createLogger } from '../logger';

const logger = createLogger('worker');
const WORKER_LOCK_ID = 42;
const LOCK_CLIENT_NAME = 'ai-news-worker-lock';
const sweepSql = readFileSync(new URL('./stale-worker-lock.sql', import.meta.url), 'utf8');

export async function tryAcquireLockClient(): Promise<PoolClient | null> {
  const client = await pool.connect();
  try {
    const result = await client.query('SELECT pg_try_advisory_lock($1) AS locked', [WORKER_LOCK_ID]);
    const locked = result.rows[0]?.locked;
    if (locked === true) {
      await client.query("SELECT set_config('application_name', $1, false)", [LOCK_CLIENT_NAME]);
      return client;
    }
    if (locked !== false) throw new Error('Missing advisory lock result');

    const holders = await client.query<{ pid: number; terminated: boolean }>(sweepSql, [WORKER_LOCK_ID, LOCK_CLIENT_NAME]);
    for (const holder of holders.rows) {
      logger.warn(holder, 'stale worker lock holder found');
    }
  } catch (error) {
    client.release(true);
    throw error;
  }
  client.release();
  return null;
}
