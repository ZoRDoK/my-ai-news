import { defineConfig, devices } from '@playwright/test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Синтетические проверки UI: Vite без API-прокси, а спеки блокируют
// незамоканные запросы API и обращения наружу.
const E2E_DIR = dirname(fileURLToPath(import.meta.url));
const PORT = 5181;
const baseURL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: E2E_DIR,
  testMatch: ['summary-clear.spec.ts', 'summary-center.spec.ts', 'summary-guard.spec.ts', 'api-read-retry.spec.ts'],
  fullyParallel: true,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: { baseURL },
  expect: { timeout: 10_000 },
  outputDir: '../test-results/summary-center',
  webServer: {
    command: `node ${resolve(E2E_DIR, 'isolated-vite.mjs')}`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 60_000,
  },
  projects: [
    { name: 'desktop', grepInvert: /@mobile/, use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 900 } } },
    { name: 'mobile', grep: /@mobile/, use: { ...devices['Pixel 7'] } },
  ],
});
