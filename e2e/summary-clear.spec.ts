import { expect, test, type Locator, type Page } from '@playwright/test';
import { attachErrorCollector, installFailClosedNetwork } from './helpers';

// Синтетический прогон очистки центра: все /api/** и внешние адреса
// перехвачены или оборваны, рабочий API, БД и worker не участвуют.
// Проверяются границы и порядок блоков с их секциями, кнопка «Очистить»
// только под непустым списком, повторные очистки, сохранение зелёной
// подсветки и состояний колонок, повторный клик, поздние ответы старых
// запусков (включая гонку same-key), отсутствие viewed для невидимого
// блока после очистки, клавиатурный фокус и мобильная ширина.

const TIMESTAMP = '2026-11-04T10:00:00.000Z';
const LONG_SUMMARY = 'SYNTHETIC длинное резюме без реальных данных. '.repeat(30) + ' SYNTHETIC_UNDIVIDED_WORD_FOR_WRAPPING_CHECK_0123456789';

const TITLES = {
  a: 'SYNTHETIC Reddit A — block boundaries',
  b: 'SYNTHETIC Reddit B — clear and focus',
  c: 'SYNTHETIC Reddit C — order and filter',
  tweet: 'SYNTHETIC X post — engagement race',
};

const REDDIT_POSTS = [
  { id: 1, weekId: 4, externalId: 't3_a', title: TITLES.a, score: 101, comments: 11 },
  { id: 2, weekId: 5, externalId: 't3_b', title: TITLES.b, score: 202, comments: 22 },
  { id: 3, weekId: 6, externalId: 't3_c', title: TITLES.c, score: 303, comments: 33 },
];

type FeedItemFixture = {
  id: number;
  externalId: string;
  title: string;
  body: string | null;
  url: string;
  score: number | null;
  commentsCount: number | null;
  viewed: boolean;
  publishedAt: string;
};

const redditItem = (id: number, post: (typeof REDDIT_POSTS)[number], viewed: boolean): FeedItemFixture => ({
  id,
  externalId: post.externalId,
  title: post.title,
  body: null,
  url: `https://example.invalid/reddit/${post.externalId}`,
  score: post.score,
  commentsCount: post.comments,
  viewed,
  publishedAt: TIMESTAMP,
});

const tweet: FeedItemFixture = {
  id: 1001,
  externalId: 'x_race',
  title: TITLES.tweet,
  body: `${TITLES.tweet}\nSecond synthetic line`,
  url: 'https://x.com/synthetic/status/777000111',
  score: null,
  commentsCount: null,
  viewed: false,
  publishedAt: TIMESTAMP,
};

function dashboardFixture(viewed: Set<number>) {
  const topDay = REDDIT_POSTS.map((post) => redditItem(post.id, post, viewed.has(post.id)));
  const topWeek = REDDIT_POSTS.map((post) => redditItem(post.weekId, post, viewed.has(post.weekId)));

  return {
    reddit: [
      {
        sourceKey: 'reddit-synthetic',
        name: 'synthetic',
        subreddit: 'synthetic',
        limit: 10,
        lastUpdatedAt: TIMESTAMP,
        lastError: null,
        itemsByMode: { new: [], top_day: topDay, top_week: topWeek },
      },
    ],
    openrouter: {
      sourceKey: 'openrouter',
      lastUpdatedAt: TIMESTAMP,
      lastError: null,
      items: [
        {
          id: 1,
          externalId: 'synthetic/model',
          name: 'Synthetic model',
          url: 'https://example.invalid/model',
          description: 'synthetic model',
          contextLength: 100_000,
          inputCostPerMillion: 1,
          createdAtSource: TIMESTAMP,
        },
      ],
    },
    opencodeGo: {
      sourceKey: null,
      lastUpdatedAt: TIMESTAMP,
      lastError: null,
      items: [
        {
          id: 1,
          externalId: 'synthetic-go',
          name: 'Synthetic Go model',
          url: 'https://example.invalid/go',
          monthlyLimitUsd: 15,
          monthlyLimitOriginalUsd: null,
          monthlyLimitNote: null,
          outputPrices: [{ label: null, value: 1.2, original: null, note: null }],
          requestsPer5h: 100,
          requestsPer5hOriginal: null,
          costPerSession: null,
          dataChangedAt: null,
          dataChangeNote: null,
          lastSeenAt: TIMESTAMP,
          missing: false,
          visible: true,
          sortOrder: 1,
        },
      ],
    },
    x: [{ sourceKey: 'x-synthetic', lastUpdatedAt: TIMESTAMP, lastError: null, items: [tweet] }],
    github: { sourceKey: null, lastUpdatedAt: TIMESTAMP, lastError: null, items: [] },
    alerts: [],
  };
}

/** GET дашборда отдаёт синтетику; POST /viewed только записывает id в набор.
 *  Неожидаемый метод не обслуживается моком, а уходит fallback'ом в
 *  fail-closed гард: тот запишет запрос и оборвёт его до сети. */
function mockDashboard(page: Page, viewed: Set<number>) {
  const posted: { ids?: number[] }[] = [];
  let gets = 0;

  page.route('**/api/dashboard/viewed', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON() as { ids?: number[] };
    for (const id of body.ids ?? []) viewed.add(id);
    posted.push(body);
    return route.fulfill({ json: { ok: true } });
  });
  page.route('**/api/dashboard', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    gets += 1;
    return route.fulfill({ json: dashboardFixture(viewed) });
  });

  return { posted: () => posted, gets: () => gets };
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const summaryKeyOf = (url: string): string => {
  const tail = url.split('/api/summaries/')[1] ?? '';
  const [sourceType = '', externalId = ''] = tail.split('/');
  return `${decodeURIComponent(sourceType)}:${decodeURIComponent(externalId)}`;
};

function summaryRow(key: string, status: 'pending' | 'ready' | 'error', text: string | null, error?: string) {
  const separator = key.indexOf(':');
  return {
    sourceType: key.slice(0, separator),
    externalId: key.slice(separator + 1),
    status,
    summary: status === 'ready' ? text : null,
    error: status === 'error' ? (error ?? 'synthetic error') : null,
    model: 'synthetic-model',
    updatedAt: TIMESTAMP,
  };
}

type SummaryOutcome = { status: 'ready' | 'error'; text?: string; error?: string };

/** API резюме: GET до POST — pending, POST делает ключ готовым. heldPost
 *  позволяет придержать ответ конкретного запуска и отпустить его позже,
 *  failPost — отдать ошибку конкретной генерации без кэша готового текста. */
function mockSummaries(page: Page, options: {
  holdPost?: (call: number, key: string) => boolean;
  failPost?: (call: number, key: string) => boolean;
  text?: (key: string) => string;
} = {}) {
  const readyText = new Map<string, string>();
  const held: Deferred<SummaryOutcome>[] = [];
  const posts: string[] = [];
  const textFor = options.text ?? ((key: string) => `SYNTHETIC summary for ${key}`);

  page.route('**/api/summaries/**', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const key = summaryKeyOf(route.request().url());
    const ready = readyText.get(key);
    return route.fulfill({ json: ready ? summaryRow(key, 'ready', ready) : summaryRow(key, 'pending', null) });
  });
  page.route('**/api/summaries', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON() as { sourceType: string; externalId: string };
    const key = `${body.sourceType}:${body.externalId}`;
    posts.push(key);

    if (options.failPost?.(posts.length, key)) {
      return route.fulfill({ json: summaryRow(key, 'error', null, 'synthetic failure') });
    }

    if (options.holdPost?.(posts.length, key)) {
      const gate = deferred<SummaryOutcome>();
      held.push(gate);
      const outcome = await gate.promise;
      // Отпущенный готовый ответ — настоящий кэш ключа, но он не затирает
      // более новый готовый запуск того же ключа (семантика race-теста).
      if (outcome.status === 'ready' && !readyText.has(key)) readyText.set(key, outcome.text ?? '');
      return route.fulfill({ json: summaryRow(key, outcome.status, outcome.text ?? null, outcome.error) });
    }

    const text = textFor(key);
    readyText.set(key, text);
    return route.fulfill({ json: summaryRow(key, 'ready', text) });
  });

  return {
    posts: () => [...posts],
    release: (index: number, outcome: SummaryOutcome) => held[index]!.resolve(outcome),
  };
}

type EngagementFixture = { likes: number | null; retweets: number | null; replies: number | null; views: number | null };

const engagementBody = (fixture: EngagementFixture) => ({ code: 200, tweet: fixture });

/** fxtwitter — только заглушка. Первый ответ можно придержать и отпустить
 *  после очистки, чтобы проверить отмену старого запуска. */
function mockEngagement(page: Page, options: {
  first: EngagementFixture;
  later: EngagementFixture;
  holdFirst?: boolean;
}) {
  const held = deferred<EngagementFixture>();
  let calls = 0;

  page.route('https://api.fxtwitter.com/**', async (route) => {
    const call = calls;
    calls += 1;
    if (call === 0 && options.holdFirst) {
      const released = await held.promise;
      return route.fulfill({ json: engagementBody(released) });
    }
    return route.fulfill({ json: engagementBody(call === 0 ? options.first : options.later) });
  });

  return {
    calls: () => calls,
    releaseFirst: (fixture: EngagementFixture) => held.resolve(fixture),
  };
}

const centerSection = (page: Page) => page.getByTestId('summary-center');
const centerEntries = (page: Page) => page.getByTestId('summary-center-entry');
const clearButton = (page: Page) => page.getByTestId('summary-center-clear');
const redditColumn = (page: Page) => page.locator('section.rounded').first();
const redditCard = (page: Page, title: string) => redditColumn(page).locator('article').filter({ hasText: title });
const rightColumn = (page: Page) => page.locator('section.rounded').nth(2);
const xCard = (page: Page, title: string) => rightColumn(page).locator('article').filter({ hasText: title });

async function openDashboard(page: Page): Promise<void> {
  const response = page.waitForResponse('**/api/dashboard');
  await page.goto('/');
  await (await response).finished();
  await expect(page.getByRole('heading', { name: 'Agent news' })).toBeVisible();
}

async function clickReddit(page: Page, title: string): Promise<void> {
  await redditCard(page, title).getByRole('button').click();
}

async function readyEntry(page: Page, title: string): Promise<Locator> {
  const entry = centerEntries(page).filter({ hasText: title });
  await expect(entry).toHaveAttribute('data-phase', 'ready');
  return entry;
}

async function documentOverflow(page: Page): Promise<{ scrollWidth: number; clientWidth: number }> {
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
}

let consoleErrors: ReturnType<typeof attachErrorCollector> | null = null;
let networkGuard: ReturnType<typeof installFailClosedNetwork> | null = null;

test.beforeEach(({ page }) => {
  consoleErrors = null;
  networkGuard = null;
  consoleErrors = attachErrorCollector(page);
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error('не задан baseURL изолированного Vite');
  networkGuard = installFailClosedNetwork(page, new URL(baseURL).origin);
});

test.afterEach(() => {
  // При падении beforeEach гарды нет: не затираем исходную ошибку вторым TypeError.
  if (networkGuard) expect.soft(networkGuard.blocked(), 'неперехваченные /api или внешние запросы').toEqual([]);
  if (consoleErrors) expect.soft(consoleErrors.unexpected(), 'неожидаемые ошибки консоли').toEqual([]);
});

test('несколько блоков: границы, свои секции и порядок; «Очистить» только под непустым списком', async ({ page }) => {
  mockDashboard(page, new Set());
  mockSummaries(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openDashboard(page);

  await expect(centerSection(page)).toHaveCount(0);
  await expect(clearButton(page)).toHaveCount(0);

  for (const post of REDDIT_POSTS) {
    await clickReddit(page, post.title);
    await readyEntry(page, post.title);
  }

  await expect(centerEntries(page)).toHaveCount(3);
  await expect(clearButton(page)).toHaveCount(1);
  await expect(clearButton(page)).toHaveText('Очистить');

  for (const post of REDDIT_POSTS) {
    const entry = centerEntries(page).filter({ hasText: post.title });
    const label = entry.locator('div').first();
    const title = entry.getByRole('heading', { level: 3 });
    const stats = entry.getByText(`▲ ${post.score} · 💬 ${post.comments}`, { exact: true });
    const summary = entry.getByTestId('summary-center-summary');
    const link = entry.getByRole('link', { name: 'Источник' });

    // Секции реально принадлежат этому блоку и идут сверху вниз.
    await expect(label).toHaveText('Reddit · r/synthetic');
    await expect(title).toHaveText(post.title);
    await expect(stats).toBeVisible();
    await expect(summary).toHaveText(`SYNTHETIC summary for reddit:${post.externalId}`);
    await expect(link).toHaveAttribute('href', `https://example.invalid/reddit/${post.externalId}`);

    const entryBox = (await entry.boundingBox())!;
    const labelBox = (await label.boundingBox())!;
    const titleBox = (await title.boundingBox())!;
    const statsBox = (await stats.boundingBox())!;
    const summaryBox = (await summary.boundingBox())!;
    const linkBox = (await link.boundingBox())!;
    for (const box of [labelBox, titleBox, statsBox, summaryBox, linkBox]) {
      expect(box.x).toBeGreaterThanOrEqual(entryBox.x - 0.5);
      expect(box.x + box.width).toBeLessThanOrEqual(entryBox.x + entryBox.width + 0.5);
      expect(box.y).toBeGreaterThanOrEqual(entryBox.y - 0.5);
      expect(box.y + box.height).toBeLessThanOrEqual(entryBox.y + entryBox.height + 0.5);
    }
    expect(titleBox.y).toBeGreaterThanOrEqual(labelBox.y + labelBox.height);
    expect(statsBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);
    expect(summaryBox.y).toBeGreaterThanOrEqual(statsBox.y + statsBox.height);
    expect(linkBox.y).toBeGreaterThanOrEqual(summaryBox.y + summaryBox.height);

    // Граница блока и цветная линейка в начале пересказа — то, что отделяет
    // блоки друг от друга и резюме от метаданных.
    const blockStyle = await entry.evaluate((node) => {
      const style = getComputedStyle(node);
      return { borderWidth: parseFloat(style.borderTopWidth), borderColor: style.borderTopColor };
    });
    expect(blockStyle.borderWidth).toBeGreaterThanOrEqual(1);
    expect(blockStyle.borderColor).not.toBe('rgba(0, 0, 0, 0)');

    const summaryStyle = await summary.evaluate((node) => {
      const style = getComputedStyle(node);
      return { borderWidth: parseFloat(style.borderLeftWidth), borderColor: style.borderLeftColor };
    });
    expect(summaryStyle.borderWidth).toBeGreaterThanOrEqual(2);
    expect(summaryStyle.borderColor).not.toBe('rgba(0, 0, 0, 0)');
  }

  // Порядок — порядок кликов, между блоками есть видимый зазор.
  const blocks = await centerEntries(page).evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, text: node.textContent ?? '' };
    }),
  );
  expect(blocks[0]!.text).toContain(TITLES.a);
  expect(blocks[1]!.text).toContain(TITLES.b);
  expect(blocks[2]!.text).toContain(TITLES.c);
  for (let index = 1; index < blocks.length; index += 1) {
    expect(blocks[index]!.top - blocks[index - 1]!.bottom).toBeGreaterThanOrEqual(4);
  }

  // Кнопка — под последним блоком и внутри раздела, а не поверх списка.
  const andSectionBox = (await centerSection(page).boundingBox())!;
  const lastBlock = blocks.at(-1)!;
  const clearBox = (await clearButton(page).boundingBox())!;
  expect(clearBox.y).toBeGreaterThanOrEqual(lastBlock.bottom - 0.5);
  expect(clearBox.y + clearBox.height).toBeLessThanOrEqual(andSectionBox.y + andSectionBox.height + 0.5);
  expect(clearBox.x).toBeGreaterThanOrEqual(andSectionBox.x - 0.5);
  expect(clearBox.x + clearBox.width).toBeLessThanOrEqual(andSectionBox.x + andSectionBox.width + 0.5);

  const overflow = await documentOverflow(page);
  await page.screenshot({ path: test.info().outputPath('desktop-blocks.png'), fullPage: true });
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
});

test('очистка: повторные циклы, зелёное слева и справа, режим Reddit и свёрнутая колонка сохраняются', async ({ page }) => {
  const dashboard = mockDashboard(page, new Set());
  mockSummaries(page);
  mockEngagement(page, {
    first: { likes: 300, retweets: 4, replies: 2, views: null },
    later: { likes: 300, retweets: 4, replies: 2, views: null },
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openDashboard(page);

  await clickReddit(page, TITLES.a);
  await clickReddit(page, TITLES.b);
  await xCard(page, TITLES.tweet).getByRole('button').click();
  await expect(centerEntries(page)).toHaveCount(3);
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-green-50/);
  await expect(redditCard(page, TITLES.b)).toHaveClass(/bg-green-50/);
  await expect(xCard(page, TITLES.tweet)).toHaveClass(/bg-green-50/);

  // Сортировка/фильтр Reddit и состояние правой колонки до очистки.
  await redditColumn(page).getByTitle('кликните чтобы переключить режим').click();
  await expect(redditColumn(page).getByText('топ за неделю')).toBeVisible();
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-green-50/);
  await rightColumn(page).getByRole('button', { name: 'свернуть' }).click();
  await expect(rightColumn(page).getByRole('button', { name: 'развернуть' })).toBeVisible();
  await expect(xCard(page, TITLES.tweet)).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('desktop-after-both-sides.png'), fullPage: true });

  const dashboardGets = dashboard.gets();
  const viewedBefore = dashboard.posted().length;

  await clearButton(page).click();
  await expect(centerEntries(page)).toHaveCount(0);
  await expect(centerSection(page)).toHaveCount(0);
  await expect(clearButton(page)).toHaveCount(0);
  await expect(redditColumn(page).getByText('топ за неделю')).toBeVisible();
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-green-50/);
  await expect(redditCard(page, TITLES.b)).toHaveClass(/bg-green-50/);
  await expect(rightColumn(page).getByRole('button', { name: 'развернуть' })).toBeVisible();
  expect(dashboard.gets(), 'очистка не перезагружает dashboard').toBe(dashboardGets);
  expect(dashboard.posted().length, 'очистка не помечает прочитанным').toBe(viewedBefore);

  // Правая колонка остаётся свёрнутой, а после разворота твит всё ещё зелёный.
  await rightColumn(page).getByRole('button', { name: 'развернуть' }).click();
  await expect(xCard(page, TITLES.tweet)).toHaveClass(/bg-green-50/);

  // Второй цикл очистки после нового блока.
  await clickReddit(page, TITLES.c);
  await readyEntry(page, TITLES.c);
  await expect(clearButton(page)).toBeVisible();
  await clearButton(page).click();
  await expect(centerEntries(page)).toHaveCount(0);
  await expect(clearButton(page)).toHaveCount(0);
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-green-50/);
  await expect(redditCard(page, TITLES.c)).toHaveClass(/bg-green-50/);
  await expect(redditColumn(page).getByText('топ за неделю')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('desktop-cleared.png'), fullPage: true });
});

test('очистка убирает только центр: ожидающие карточки обеих колонок остаются оранжевыми', async ({ page }) => {
  mockDashboard(page, new Set());
  const summaries = mockSummaries(page, { holdPost: (call) => call <= 2 });
  mockEngagement(page, {
    first: { likes: 300, retweets: 4, replies: 2, views: null },
    later: { likes: 300, retweets: 4, replies: 2, views: null },
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openDashboard(page);

  await clickReddit(page, TITLES.a);
  await xCard(page, TITLES.tweet).getByRole('button').click();
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-orange-100/);
  await expect(xCard(page, TITLES.tweet)).toHaveClass(/bg-orange-100/);
  await expect(centerEntries(page)).toHaveCount(2);
  await expect(clearButton(page)).toBeVisible();

  let summaryResponses = 0;
  page.on('response', (response) => {
    if (response.request().method() === 'POST' && response.url().endsWith('/api/summaries')) summaryResponses += 1;
  });

  await clearButton(page).click();
  await expect(centerEntries(page)).toHaveCount(0);
  await expect(clearButton(page)).toHaveCount(0);

  // Именно в момент очистки: центр пуст, а ожидание слева и справа не сброшено.
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-orange-100/);
  await expect(xCard(page, TITLES.tweet)).toHaveClass(/bg-orange-100/);
  await page.screenshot({ path: test.info().outputPath('desktop-cleared-waiting.png'), fullPage: true });

  summaries.release(0, { status: 'ready', text: 'SYNTHETIC late summary' });
  summaries.release(1, { status: 'ready', text: 'SYNTHETIC late tweet summary' });
  await expect.poll(() => summaryResponses).toBe(2);
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-green-50/);
  await expect(xCard(page, TITLES.tweet)).toHaveClass(/bg-green-50/);
  await expect(centerEntries(page), 'поздние ответы не возвращают блоки в центр').toHaveCount(0);
});

test('после очистки повторный клик по обеим сторонам и по тому же элементу снова добавляет блок', async ({ page }) => {
  mockDashboard(page, new Set());
  const summaries = mockSummaries(page);
  mockEngagement(page, {
    first: { likes: 300, retweets: 4, replies: 2, views: null },
    later: { likes: 300, retweets: 4, replies: 2, views: null },
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openDashboard(page);

  // Тот же Reddit-элемент после очистки.
  await clickReddit(page, TITLES.a);
  await readyEntry(page, TITLES.a);
  await clearButton(page).click();
  await expect(centerEntries(page)).toHaveCount(0);

  await clickReddit(page, TITLES.a);
  await readyEntry(page, TITLES.a);
  await expect(centerEntries(page)).toHaveCount(1);
  await expect(centerEntries(page).first()).toContainText(`SYNTHETIC summary for reddit:t3_a`);
  await clearButton(page).click();
  await expect(centerEntries(page)).toHaveCount(0);

  // Та же X-карточка после очистки.
  await xCard(page, TITLES.tweet).getByRole('button').click();
  await readyEntry(page, TITLES.tweet);
  await clearButton(page).click();
  await expect(centerEntries(page)).toHaveCount(0);

  await xCard(page, TITLES.tweet).getByRole('button').click();
  await readyEntry(page, TITLES.tweet);
  await expect(centerEntries(page)).toHaveCount(1);
  await expect(xCard(page, TITLES.tweet)).toHaveClass(/bg-green-50/);
  await expect(clearButton(page)).toBeVisible();

  // Повторный клик читает готовый кэш: второй POST на тот же ключ не нужен.
  expect(summaries.posts()).toEqual(['reddit:t3_a', 'x_rss:x_race']);
});

test('ошибка резюме: очистка убирает блок, карточка остаётся новой, повторный клик запускает новую генерацию', async ({ page }) => {
  const dashboard = mockDashboard(page, new Set());
  const summaries = mockSummaries(page, { failPost: (call) => call === 1 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openDashboard(page);

  await clickReddit(page, TITLES.a);
  const failed = centerEntries(page).filter({ hasText: TITLES.a });
  await expect(failed).toHaveAttribute('data-phase', 'error');
  await expect(failed.getByText('не удалось: synthetic failure')).toBeVisible();
  // Ошибка не делает карточку прочитанной: она остаётся янтарной и новой.
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-amber-50/);
  await expect(redditCard(page, TITLES.a)).not.toHaveClass(/bg-green-50|bg-orange-100/);
  expect(dashboard.posted(), 'ошибка не помечает пост прочитанным').toEqual([]);
  await expect(clearButton(page), 'кнопка есть и под ошибочным блоком').toBeVisible();

  await clearButton(page).click();
  await expect(centerEntries(page)).toHaveCount(0);
  await expect(centerSection(page)).toHaveCount(0);
  // Состояние карточки после очистки не изменилось.
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-amber-50/);
  expect(dashboard.posted()).toEqual([]);

  // Повторный клик после очистки — новая генерация, а не сохранённая ошибка.
  await clickReddit(page, TITLES.a);
  const retried = await readyEntry(page, TITLES.a);
  await expect(retried.getByTestId('summary-center-summary')).toHaveText('SYNTHETIC summary for reddit:t3_a');
  await expect(retried).not.toContainText('не удалось');
  await expect(centerEntries(page)).toHaveCount(1);
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-green-50/);
  expect(summaries.posts(), 'повторный клик — новый POST').toEqual(['reddit:t3_a', 'reddit:t3_a']);
  expect(dashboard.posted(), 'готовое резюме помечает пост прочитанным').toEqual([{ ids: [1, 4] }]);
});

test('поздний ответ ранее начатого запроса не возвращает блок в очищенный центр', async ({ page }) => {
  mockDashboard(page, new Set());
  const summaries = mockSummaries(page, { holdPost: (call) => call === 1 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openDashboard(page);

  await clickReddit(page, TITLES.a);
  await expect(centerEntries(page).filter({ hasText: TITLES.a })).toHaveAttribute('data-phase', 'waiting');
  await expect(clearButton(page)).toBeVisible();

  await clearButton(page).click();
  await expect(centerEntries(page)).toHaveCount(0);
  // Ожидание на левой стороне не сбрасывается самой очисткой.
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-orange-100/);

  const lateResponse = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/api/summaries'),
  );
  summaries.release(0, { status: 'ready', text: 'SYNTHETIC late summary' });
  await lateResponse;

  // Барьер: следующий готовый блок доказывает, что поздний ответ уже обработан.
  await clickReddit(page, TITLES.b);
  await readyEntry(page, TITLES.b);

  await expect(centerEntries(page)).toHaveCount(1);
  await expect(centerEntries(page).filter({ hasText: TITLES.a })).toHaveCount(0);
  // Карточка A не вернулась в янтарное «новое»: ожидание сохранено, а ответ
  // либо ещё в пути (оранжевый), либо уже готов (зелёный).
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-orange-100|bg-green-50/);
  await expect(redditCard(page, TITLES.a)).not.toHaveClass(/bg-amber-50/);
});

test('поздний ready после очистки не помечает просмотренным невидимый блок', async ({ page }) => {
  const dashboard = mockDashboard(page, new Set());
  const summaries = mockSummaries(page, { holdPost: (call) => call === 1 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openDashboard(page);

  await clickReddit(page, TITLES.a);
  await expect(centerEntries(page).filter({ hasText: TITLES.a })).toHaveAttribute('data-phase', 'waiting');
  await expect(clearButton(page)).toBeVisible();
  expect(dashboard.posted(), 'до готовности viewed не отправлялся').toEqual([]);

  await clearButton(page).click();
  await expect(centerEntries(page)).toHaveCount(0);
  await expect(clearButton(page)).toHaveCount(0);

  const lateResponse = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/api/summaries'),
  );
  summaries.release(0, { status: 'ready', text: 'SYNTHETIC late summary' });
  await lateResponse;

  // Барьер: готовность B доказывает, что продолжение старого запуска уже
  // выполнилось, а его viewed-запрос (если бы был) дошёл до перехвата.
  await clickReddit(page, TITLES.b);
  await readyEntry(page, TITLES.b);

  await expect(centerEntries(page)).toHaveCount(1);
  await expect(centerEntries(page).filter({ hasText: TITLES.a })).toHaveCount(0);
  // Подсветка вправе естественно доготовиться, но не вернуться в «новое».
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-orange-100|bg-green-50/);
  await expect(redditCard(page, TITLES.a)).not.toHaveClass(/bg-amber-50/);
  expect(dashboard.posted(), 'поздний ready не помечает невидимый блок прочитанным').toEqual([{ ids: [2, 5] }]);
});

test('гонка same-key: ответ старого запуска не перезаписывает новый блок', async ({ page }) => {
  const dashboard = mockDashboard(page, new Set());
  const summaries = mockSummaries(page, {
    holdPost: (call) => call === 1,
    text: (key) => `SYNTHETIC summary NEW for ${key}`,
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openDashboard(page);

  await clickReddit(page, TITLES.a);
  await expect(centerEntries(page).filter({ hasText: TITLES.a })).toHaveAttribute('data-phase', 'waiting');
  await clearButton(page).click();
  await expect(centerEntries(page)).toHaveCount(0);

  // Новый запуск того же ключа успевает стать готовым раньше старого ответа.
  await clickReddit(page, TITLES.a);
  await readyEntry(page, TITLES.a);
  const raced = centerEntries(page).filter({ hasText: TITLES.a });
  await expect(raced.getByTestId('summary-center-summary')).toHaveText('SYNTHETIC summary NEW for reddit:t3_a');

  const oldResponse = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/api/summaries'),
  );
  summaries.release(0, { status: 'ready', text: 'SYNTHETIC summary OLD for reddit:t3_a' });
  await oldResponse;

  await clickReddit(page, TITLES.b);
  await readyEntry(page, TITLES.b);

  await expect(centerEntries(page)).toHaveCount(2);
  await expect(centerEntries(page).filter({ hasText: TITLES.a })).toHaveCount(1);
  await expect(raced.getByTestId('summary-center-summary')).toHaveText('SYNTHETIC summary NEW for reddit:t3_a');
  await expect(raced).not.toContainText('OLD');
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-green-50/);
  expect(dashboard.posted(), 'старый запуск не помечает A второй раз').toEqual([{ ids: [1, 4] }, { ids: [2, 5] }]);
});

test('поздние счётчики X старого запуска не перезаписывают новый блок', async ({ page }) => {
  mockDashboard(page, new Set());
  mockSummaries(page);
  const engagement = mockEngagement(page, {
    first: { likes: 111, retweets: 3, replies: 1, views: null },
    later: { likes: 222, retweets: 5, replies: 7, views: null },
    holdFirst: true,
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openDashboard(page);

  await xCard(page, TITLES.tweet).getByRole('button').click();
  await readyEntry(page, TITLES.tweet);
  await expect.poll(() => engagement.calls()).toBe(1);

  await clearButton(page).click();
  await expect(centerEntries(page)).toHaveCount(0);

  await xCard(page, TITLES.tweet).getByRole('button').click();
  const entry = await readyEntry(page, TITLES.tweet);
  await expect(entry).toContainText('❤ 222');
  await expect(entry).toContainText('🔁 5');
  await expect(entry).toContainText('💬 7');

  const lateResponse = page.waitForResponse('https://api.fxtwitter.com/**');
  engagement.releaseFirst({ likes: 111, retweets: 3, replies: 1, views: null });
  await lateResponse;

  await clickReddit(page, TITLES.b);
  await readyEntry(page, TITLES.b);

  await expect(centerEntries(page).filter({ hasText: TITLES.tweet })).toHaveCount(1);
  await expect(entry).toContainText('❤ 222');
  await expect(entry).toContainText('💬 7');
  await expect(entry).not.toContainText('111');
  await expect(xCard(page, TITLES.tweet)).toHaveClass(/bg-green-50/);
});

test('клавиатура: «Очистить» достижима Tab и имеет видимый focus', async ({ page }) => {
  mockDashboard(page, new Set());
  mockSummaries(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openDashboard(page);

  await clickReddit(page, TITLES.a);
  await readyEntry(page, TITLES.a);

  // От последней интерактивной секции блока Tab ведёт прямо на кнопку.
  await centerEntries(page).getByRole('link', { name: 'Источник' }).focus();
  await page.keyboard.press('Tab');
  await expect(clearButton(page)).toBeFocused();

  const focus = await clearButton(page).evaluate((node) => {
    const style = getComputedStyle(node);
    return {
      focusVisible: node.matches(':focus-visible'),
      outlineStyle: style.outlineStyle,
      outlineWidth: parseFloat(style.outlineWidth),
      outlineColor: style.outlineColor,
    };
  });
  expect(focus.focusVisible).toBe(true);
  expect(focus.outlineStyle).not.toBe('none');
  expect(focus.outlineWidth).toBeGreaterThanOrEqual(2);
  expect(focus.outlineColor).not.toBe('rgba(0, 0, 0, 0)');
  await page.screenshot({ path: test.info().outputPath('desktop-focus.png') });
});

test('@mobile мобильная ширина: несколько блоков, кнопка под списком, touch-очистка и нет overflow', async ({ page }) => {
  mockDashboard(page, new Set());
  mockSummaries(page, { text: (key) => `${LONG_SUMMARY} ${key}` });
  mockEngagement(page, {
    first: { likes: 300, retweets: 4, replies: 2, views: null },
    later: { likes: 300, retweets: 4, replies: 2, views: null },
  });
  await openDashboard(page);

  await clickReddit(page, TITLES.a);
  await readyEntry(page, TITLES.a);
  await xCard(page, TITLES.tweet).getByRole('button').tap();
  await readyEntry(page, TITLES.tweet);
  await expect(centerEntries(page)).toHaveCount(2);
  await expect(clearButton(page)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('mobile-after-both-sides.png'), fullPage: true });

  // Длинное неразрывное слово проверяем на самом скроллере резюме, а не только
  // по документу: блок не должен получить горизонтальный скролл изнутри.
  const scroller = centerEntries(page).filter({ hasText: TITLES.a }).getByTestId('summary-center-summary');
  await expect(scroller).toContainText('SYNTHETIC_UNDIVIDED_WORD_FOR_WRAPPING_CHECK_0123456789');
  const scrollerOverflow = await scroller.evaluate((node) => ({
    scrollWidth: node.scrollWidth,
    clientWidth: node.clientWidth,
  }));

  const overflow = await documentOverflow(page);
  const sectionBox = (await centerSection(page).boundingBox())!;
  const lastEntryBox = (await centerEntries(page).last().boundingBox())!;
  const clearBox = (await clearButton(page).boundingBox())!;
  const summaryBox = (await centerEntries(page).first().getByTestId('summary-center-summary').boundingBox())!;
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
  expect(clearBox.y).toBeGreaterThanOrEqual(lastEntryBox.y + lastEntryBox.height - 0.5);
  expect(clearBox.x + clearBox.width).toBeLessThanOrEqual(sectionBox.x + sectionBox.width + 0.5);
  expect(summaryBox.x + summaryBox.width).toBeLessThanOrEqual(overflow.clientWidth + 1);
  expect(scrollerOverflow.scrollWidth, 'длинное слово не рвёт внутренний скролл резюме').toBeLessThanOrEqual(
    scrollerOverflow.clientWidth + 1,
  );

  await clearButton(page).tap();
  await expect(centerEntries(page)).toHaveCount(0);
  await expect(clearButton(page)).toHaveCount(0);
  await expect(redditCard(page, TITLES.a)).toHaveClass(/bg-green-50/);
  await expect(xCard(page, TITLES.tweet)).toHaveClass(/bg-green-50/);
  await page.screenshot({ path: test.info().outputPath('mobile-cleared.png'), fullPage: true });
});
