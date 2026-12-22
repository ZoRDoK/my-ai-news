/** Pino logger: JSON lines to stdout, captured by systemd/journald.
 *
 *  One child logger per component, so `journalctl --user -u ai-news.service |
 *  grep '"name":"worker"'` narrows the stream without the old hand-written
 *  `[worker]` prefixes.
 *  The destination is synchronous on purpose: several worker/server exits call
 *  process.exit right after logging, and a buffered write would be lost. */

import pino from 'pino';
import { appConfig } from './config/app';

const baseLogger = pino(
  {
    level: appConfig.logLevel,
    base: { app: 'ai-news' },
    timestamp: pino.stdTimeFunctions.isoTime,
    // Error objects must be logged under the `err` key to keep message/stack.
    serializers: { err: pino.stdSerializers.err },
  },
  pino.destination({ dest: 1, sync: true }),
);

export function createLogger(name: string) {
  return baseLogger.child({ name });
}
