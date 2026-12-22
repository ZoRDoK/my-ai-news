import type { Page } from '@playwright/test';

/** Fail-closed: разрешена только локальная статика приложения; любой
 *  необработанный /api и любой внешний адрес обрываются и попадают в отчёт.
 *  Ставится до моков теста, поэтому моки перехватывают первыми, а всё
 *  неперехваченное доходит сюда и не покидает браузер.
 *  Это context.route: popup и новые страницы того же контекста тоже под
 *  гардом, а моки спеков на уровне page остаются приоритетнее правила. */
export function installFailClosedNetwork(
  page: Page,
  appOrigin: string,
): { blocked: () => string[]; drain: () => string[] } {
  const blocked: string[] = [];
  page.context().route('**/*', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    // data:/blob: — не сетевые запросы, их прогон не покидает.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return route.continue();

    // /api и /api/... — API в любом виде: завершающий слеш не делает путь статикой.
    const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/');
    if (url.origin === appOrigin && !isApi) return route.continue();

    blocked.push(`${request.method()} ${url.href}`);
    return route.abort('blockedbyclient');
  });
  return {
    blocked: () => [...blocked],
    // Забирает записи и очищает список: нужно тесту самого гарда, чтобы его
    // намеренно заблокированные запросы не выглядели утечкой в afterEach.
    drain: () => blocked.splice(0),
  };
}

/** Собирает ошибки страницы/консоли теста. Известный внешний шум
 *  (api.fxtwitter.com для лайв-энгейджмента твитов) фильтруется;
 *  expectNoise добавляет ошибки, ожидаемые в сценарии конкретного теста. */
export function attachErrorCollector(page: Page): {
  errors: () => string[];
  unexpected: () => string[];
  expectNoise: (pattern: RegExp) => void;
} {
  const errors: string[] = [];
  const expectedNoise: RegExp[] = [];
  const knownNoise = /fxtwitter/i;
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return {
    errors: () => errors,
    unexpected: () => errors.filter((text) => !knownNoise.test(text) && !expectedNoise.some((pattern) => pattern.test(text))),
    expectNoise: (pattern: RegExp) => expectedNoise.push(pattern),
  };
}

export const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
