import { expect, test, type Page } from '@playwright/test';
import { attachErrorCollector, installFailClosedNetwork } from './helpers';

const empty = { sourceKey: null, lastUpdatedAt: null, lastError: null, items: [] };
const fixtures = {
  '/api/dashboard': { reddit: [], x: [], alerts: [], openrouter: empty, openrouterFree: empty, opencodeGo: empty, github: empty },
  '/api/sources': {
    sources: [{
      sourceKey: 'reddit-fixture', type: 'reddit', name: 'Тестовый источник', url: 'https://fixture.invalid/',
      limit: 10, refreshIntervalMinutes: 30, defaultRefreshIntervalMinutes: 30, refreshIntervalOverridden: false,
      enabled: true, nextRunAt: null, lastAttemptAt: null, lastSuccessAt: null, lastError: null,
      lastDurationMs: null, failureCount: 0, process: 'тест',
    }],
    rateLimit: [],
    worker: { pollIntervalSeconds: 30, maxConcurrency: 3, sourceMaxDurationSeconds: 900, redditTopStaleMinutes: 120,
      fetchTimeoutSeconds: 20, backoffBaseMinutes: 5, backoffCapMinutes: 480 },
  },
  '/api/settings/display-limits': { limits: { default: 5, overrides: {} } },
  '/api/settings/summary': {
    settings: { provider: 'fixture', model: 'fixture-model', reasoningLevel: null },
    providers: [{ id: 'fixture', name: 'Тест', models: [{ id: 'fixture-model', name: 'Тестовая модель', levels: [] }] }],
    loadedAt: '2026-11-01T10:00:00Z',
  },
};

let network: ReturnType<typeof installFailClosedNetwork>;
let consoleErrors: ReturnType<typeof attachErrorCollector>;

test.beforeEach(({ page, baseURL }) => {
  if (!baseURL) throw new Error('не задан baseURL изолированного Vite');
  network = installFailClosedNetwork(page, new URL(baseURL).origin);
  consoleErrors = attachErrorCollector(page);
  consoleErrors.expectNoise(/^Failed to load resource: the server responded with a status of 503\b/);
});

test.afterEach(() => {
  expect.soft(network.blocked(), 'неперехваченные запросы, включая любые мутации').toEqual([]);
  expect.soft(consoleErrors.unexpected(), 'неожиданные ошибки браузера').toEqual([]);
});

async function mockReads(page: Page, target: keyof typeof fixtures, failOn: number[]): Promise<void> {
  let reads = 0;
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' || !Object.hasOwn(fixtures, path)) return route.fallback();
    if (path === target && failOn.includes(++reads)) return route.fulfill({ status: 503, body: 'не доступно' });

    if (path === '/api/dashboard' && target === path) {
      const label = reads === 2 ? 'Первый снимок' : 'Свежий снимок';
      return route.fulfill({ json: { ...fixtures[path], alerts: [{ sourceKey: 'fixture', label, ageMinutes: 3, detail: 'тест' }] } });
    }
    return route.fulfill({ json: fixtures[path as keyof typeof fixtures] });
  });
}

test('настройки резюме: GET 503 можно повторить из панели', async ({ page }) => {
  await mockReads(page, '/api/settings/summary', [1]);
  await page.goto('/');
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();

  const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Резюме постов' }) });
  const alert = panel.getByRole('alert');
  const model = panel.getByRole('combobox', { name: 'модель', exact: true });
  await expect(alert).toContainText('Не удалось загрузить настройки резюме');
  await expect(model).toHaveCount(0);
  await alert.getByRole('button', { name: 'Повторить' }).click();
  await expect(model).toHaveValue('fixture-model');
  await expect(alert).toHaveCount(0);
});

test('источники: GET 503 показывает ошибку и повтор возвращает таблицу', async ({ page }) => {
  await mockReads(page, '/api/sources', [1]);
  await page.goto('/');
  await page.getByRole('button', { name: 'Настройки', exact: true }).click();

  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Не удалось загрузить информацию об источниках');
  await alert.getByRole('button', { name: 'Повторить' }).click();
  await expect(page.getByRole('table').first().getByRole('checkbox', { name: 'Тестовый источник' })).toBeVisible();
  await expect(alert).toHaveCount(0);
});

test('дашборд: GET 503 можно повторить, а сбой обновления не стирает снимок', async ({ page }) => {
  await mockReads(page, '/api/dashboard', [1, 3]);
  await page.goto('/');

  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Не удалось загрузить дашборд');
  await alert.getByRole('button', { name: 'Повторить' }).click();
  await expect(page.getByText(/Первый снимок/)).toBeVisible();
  await expect(alert).toHaveCount(0);

  await page.getByRole('button', { name: 'обновить страницу' }).click();
  await expect(alert).toBeVisible();
  await expect(page.getByText(/Первый снимок/)).toBeVisible();
  await alert.getByRole('button', { name: 'Повторить' }).click();
  await expect(page.getByText(/Свежий снимок/)).toBeVisible();
  await expect(page.getByText(/Первый снимок/)).toHaveCount(0);
  await expect(alert).toHaveCount(0);
});
