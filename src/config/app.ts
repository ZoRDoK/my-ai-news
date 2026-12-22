/** App-level runtime settings (server, worker, logging); the per-fetcher
 *  tunables live in src/fetchers/config.ts. */

import './env';

export const appConfig = {
  /** Pino threshold: trace|debug|info|warn|error|fatal, silent in tests. */
  logLevel: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  apiHost: process.env.API_HOST ?? '127.0.0.1',
  apiPort: Number(process.env.API_PORT ?? 3002),
  notifySocket: process.env.NOTIFY_SOCKET,
} as const;
