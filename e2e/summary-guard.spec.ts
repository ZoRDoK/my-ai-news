import { expect, test } from '@playwright/test';
import { installFailClosedNetwork } from './helpers';

// Проверка самого fail-closed гарда изолированного прогона: всё, что не
// локальная статика приложения, обрывается до сети — включая /api без
// завершающего слеша и запросы popup-страниц того же контекста.
// Приложение здесь не открывается: ни один запрос не покидает браузер.

let networkGuard: ReturnType<typeof installFailClosedNetwork> | null = null;

test.beforeEach(({ page }) => {
  networkGuard = null;
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error('не задан baseURL изолированного Vite');
  networkGuard = installFailClosedNetwork(page, new URL(baseURL).origin);
});

test.afterEach(() => {
  if (networkGuard) expect.soft(networkGuard.blocked(), 'гард не должен оставлять незасчитанных запросов').toEqual([]);
});

test('гард обрывает /api без слеша и запросы popup-страниц контекста', async ({ page }) => {
  if (!networkGuard) throw new Error('гард не установлен');
  const guard = networkGuard;
  const baseURL = test.info().project.use.baseURL!;

  // /api без завершающего слеша — API, а не статика приложения.
  const apiResult = await page.evaluate(
    (url) => fetch(url, { method: 'POST' }).then(() => 'gone', () => 'blocked'),
    `${baseURL}/api`,
  );
  expect(apiResult, 'запрос к /api должен обрываться гардом').toBe('blocked');
  await expect.poll(() => guard.blocked()).toContain(`POST ${baseURL}/api`);

  // Popup — новая страница того же контекста: его запрос тоже под гардом.
  await page.setContent('<a id="popup" href="https://example.invalid/synthetic-popup" target="_blank">popup</a>');
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('link', { name: 'popup' }).click();
  const popup = await popupPromise;
  await expect.poll(() => guard.blocked()).toContain('GET https://example.invalid/synthetic-popup');

  // Оба запроса зафиксированы и не ушли в сеть.
  expect(guard.drain()).toEqual(
    expect.arrayContaining([`POST ${baseURL}/api`, 'GET https://example.invalid/synthetic-popup']),
  );
  expect(guard.blocked(), 'после drain записей нет').toEqual([]);

  await popup.close();
});

test('fallback мока отдаёт неожиданный метод гарду, а не сети', async ({ page }) => {
  if (!networkGuard) throw new Error('гард не установлен');
  const guard = networkGuard;
  const baseURL = test.info().project.use.baseURL!;

  // Так моки спеков резюме гасят чужой метод: сами его не обслуживают и не
  // обрывают, а передают следующему обработчику — контекстному гарду.
  const mocked: string[] = [];
  await page.route('**/api/summaries', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    mocked.push(route.request().method());
    return route.fulfill({ json: { ok: true } });
  });

  const wrongMethod = await page.evaluate(
    (url) => fetch(url).then(() => 'answered', () => 'blocked'),
    `${baseURL}/api/summaries`,
  );
  expect(wrongMethod, 'чужой метод не должен получить ответ').toBe('blocked');
  await expect.poll(() => guard.blocked()).toContain(`GET ${baseURL}/api/summaries`);
  expect(mocked, 'мок чужой метод не обслуживал').toEqual([]);

  // Свой метод по-прежнему обслуживает мок и до гарда не доходит.
  await page.evaluate((url) => fetch(url, { method: 'POST' }).catch(() => null), `${baseURL}/api/summaries`);
  expect(mocked, 'свой метод обслуживает мок').toEqual(['POST']);

  // В гарде ровно один запрос — чужой метод; drain очищает отчёт под afterEach.
  expect(guard.drain()).toEqual([`GET ${baseURL}/api/summaries`]);
});
