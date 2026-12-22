// .env must be loaded before the pool reads DATABASE_URL (and before the
// logger above it reads LOG_LEVEL from the same file).
import '../config/env';

import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { createLogger } from '../logger';

const logger = createLogger('db');

const { Pool } = pg;

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error('DATABASE_URL is required');
}

// TCP keepalive: without it, idle pool clients behind NAT (the app talks to
// postgres exposed from docker) can freeze forever on a dropped peer — the
// client never learns the connection is dead and the server session lingers.
export const pool = new Pool({
  connectionString,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

// node-postgres emits an 'error' event on the pool when an idle client hits a
// background error (e.g. the server closing a stale connection). With no
// listener Node treats it as an unhandled 'error' event and crashes the
// process. Log it and keep the pool usable.
pool.on('error', (err) => {
  logger.error({ err }, 'idle client error');
});

export const db = drizzle(pool);

export type Db = typeof db;
