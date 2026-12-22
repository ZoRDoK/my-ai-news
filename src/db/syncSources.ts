/**
 * Standalone runner for `npm run db:sync-sources`.
 *
 * The source-sync logic lives in `src/config/sources.ts` (syncSourceConfigs)
 * and runs automatically when the worker boots. This script exposes the same
 * sync as a one-off command so sources can be reconciled without starting the
 * worker (e.g. right after editing sourceDefinitions, or after a DB restore).
 */

import { pool } from './client';
import { syncSourceConfigs } from '../config/sources';
import { createLogger } from '../logger';

const logger = createLogger('sync-sources');

async function main(): Promise<void> {
  await syncSourceConfigs();
  logger.info('done');
}

main()
  .then(() => pool.end())
  .catch(async (error) => {
    logger.error({ err: error }, 'failed');
    await pool.end();
    process.exit(1);
  });