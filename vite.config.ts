/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import solid from 'vite-plugin-solid';

export default defineConfig(({ mode }) => {
  const isTest = process.env.VITEST === 'true' || process.env.VITEST === '1' || mode === 'test';
  return {
    // Tests must not load a developer .env through Vite.
    ...(isTest ? { envDir: false as const } : {}),
    plugins: [solid()],
    test: {
      environment: 'node',
      maxWorkers: 1,
      fileParallelism: false,
      // e2e/*.spec.ts — территория Playwright (npm run test:e2e), не vitest.
      include: ['src/**/*.test.ts'],
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
      proxy: {
        '/api': {
          target: 'http://127.0.0.1:3002',
          changeOrigin: true,
        },
      },
    },
  };
});
