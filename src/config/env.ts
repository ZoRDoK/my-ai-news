/** Node-native .env loading (replaces the dotenv dependency). Imported before
 *  anything reads process.env — a missing file is fine, plain environment
 *  variables are used then. Test runs never read a developer .env. */

const isVitest = process.env.VITEST === 'true' || process.env.VITEST === '1';
const isTestRun = isVitest || process.env.NODE_ENV === 'test';

if (!isTestRun) {
  try {
    process.loadEnvFile();
  } catch {
    // no .env in cwd
  }
}

// Vitest collection imports db/client, which requires DATABASE_URL. Supply an
// explicitly unreachable loopback DSN only under Vitest and never override a
// configured value (runtime stays fail-closed).
if (isVitest && !process.env.DATABASE_URL) {
  process.env.DATABASE_URL = 'postgres://127.0.0.1:1/ai_news_test';
}
