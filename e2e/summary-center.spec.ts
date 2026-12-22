import { expect, test, type Page } from '@playwright/test';
import { attachErrorCollector, installFailClosedNetwork } from './helpers';

// Фокусный браузерный прогон без рабочего API и БД: дашборд, пометка
// просмотра, API резюме и fxtwitter перехвачены, LLM и внешних запросов нет.
// Проверяется вся задача целиком — подсветка карточки, блок в центре,
// стабильная высота, отсутствие скачков ленты, сброс по Ctrl-R, ошибка без
// пометки прочитанным, полный текст твита и его счётчики.

const SUMMARY_TEXT = 'Краткое резюме треда на русском: главное мнение из комментариев.';
const LONG_SUMMARY = Array.from({ length: 30 }, (_, i) => `Абзац ${i + 1}: подробное мнение комментаторов про релиз и цены.`).join('\n\n');
const TIMESTAMP = '2026-10-29T10:00:00.000Z';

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

/** Строка поста в конкретном режиме: id свой у каждой строки, метрики — от поста. */
const redditItem = (id: number, post: number, title: string, viewed: boolean): FeedItemFixture => ({
  id,
  externalId: `t3_${post}`,
  title,
  body: null,
  url: `https://www.reddit.com/r/opencode/comments/post${post}/`,
  score: 100 + post,
  commentsCount: 10 + post,
  viewed,
  publishedAt: TIMESTAMP,
});

const tweet = (id: number, title: string, body: string | null, score: number | null): FeedItemFixture => ({
  id: 1000 + id,
  externalId: `x_${id}`,
  title,
  body,
  url: `https://x.com/opencode/status/${5000 + id}`,
  score,
  commentsCount: null,
  viewed: false,
  publishedAt: TIMESTAMP,
});

const TITLES = {
  first: 'First English thread title',
  second: 'Second English thread title',
  third: 'Third English thread title',
  tweet: 'English tweet title',
  mirror: 'Tweet without likes',
};

/** У гостевого API заголовок твита — первая строка, полный текст лежит в body. */
const TWEET_BODY = `${TITLES.tweet}\nSecond line of the tweet body\nThird line of the tweet body`;

/** Дашборд-фикстура; прочитанность берём из изменяемого набора, чтобы после
 *  Ctrl-R карточки выглядели как обычные прочитанные. */
function dashboardFixture(viewed: Set<number>) {
  // Один пост живёт отдельной строкой в каждом режиме (уникальность по
  // источник + external_id + mode), поэтому id у top_day и top_week разные.
  const topDay = [
    redditItem(1, 1, TITLES.first, viewed.has(1)),
    redditItem(2, 2, TITLES.second, viewed.has(2)),
    redditItem(3, 3, TITLES.third, viewed.has(3)),
  ];
  const topWeek = [
    redditItem(4, 1, TITLES.first, viewed.has(4)),
    redditItem(5, 2, TITLES.second, viewed.has(5)),
    redditItem(6, 3, TITLES.third, viewed.has(6)),
  ];
  return {
    reddit: [
      {
        sourceKey: 'reddit-opencode',
        name: 'opencode',
        subreddit: 'opencode',
        limit: 10,
        lastUpdatedAt: TIMESTAMP,
        lastError: null,
        itemsByMode: { new: [] as FeedItemFixture[], top_day: topDay, top_week: topWeek },
      },
    ],
    openrouter: {
      sourceKey: 'openrouter',
      lastUpdatedAt: TIMESTAMP,
      lastError: null,
      items: [
        {
          id: 1,
          externalId: 'or-1',
          name: 'Test model',
          url: 'https://openrouter.ai/test',
          description: 'test model',
          contextLength: 200_000,
          inputCostPerMillion: 1.5,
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
          externalId: 'go-1',
          name: 'Go test model',
          url: 'https://opencode.ai/test',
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
    x: [
      {
        sourceKey: 'x-opencode',
        lastUpdatedAt: TIMESTAMP,
        lastError: null,
        items: [tweet(1, TITLES.tweet, TWEET_BODY, 1234), tweet(2, TITLES.mirror, null, null)],
      },
    ],
    github: { sourceKey: null, lastUpdatedAt: TIMESTAMP, lastError: null, items: [] },
    alerts: [],
  };
}

/** Живые данные не трогаем: GET дашборда отдаёт фикстуру, POST /viewed только
 *  записывает id в набор для следующего рендера. */
function mockDashboard(page: Page, viewed: Set<number>, fixture = dashboardFixture) {
  const posted: { ids?: number[] }[] = [];
  page.route('**/api/dashboard/viewed', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON() as { ids?: number[] };
    for (const id of body.ids ?? []) viewed.add(id);
    posted.push(body);
    return route.fulfill({ json: { ok: true } });
  });
  page.route('**/api/dashboard', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ json: fixture(viewed) });
  });
  return { posted: () => posted };
}

type SummaryMockOptions = {
  /** Сколько GET-поллов после POST остаются pending (0 — готово на первом). */
  readyPolls?: number;
  /** POST сразу отдаёт готовое резюме. */
  immediateReady?: boolean;
  /** POST отдаёт строку со статусом error с этим текстом. */
  error?: string;
  summaryText?: string;
};

/** API резюме: первый GET — pending, POST запускает «генерацию», дальше GET
 *  поллится. Никаких сетевых и LLM-вызовов. */
function mockSummaries(page: Page, options: SummaryMockOptions = {}) {
  const readyPolls = options.readyPolls ?? 0;
  const polls = new Map<string, number>();
  const started = new Set<string>();
  let posts = 0;

  const keyOf = (url: string): string => {
    const [sourceType = '', externalId = ''] = (url.split('/api/summaries/')[1] ?? '').split('/');
    return `${decodeURIComponent(sourceType)}:${decodeURIComponent(externalId)}`;
  };
  const row = (key: string, status: 'pending' | 'ready' | 'error') => ({
    sourceType: key.startsWith('reddit:') ? 'reddit' : 'x_rss',
    externalId: key.slice(key.indexOf(':') + 1),
    status,
    summary: status === 'ready' ? (options.summaryText ?? SUMMARY_TEXT) : null,
    error: status === 'error' ? (options.error ?? 'провайдер недоступен') : null,
    model: 'test-model',
    updatedAt: TIMESTAMP,
  });

  page.route('**/api/summaries/**', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const key = keyOf(route.request().url());
    if (!started.has(key)) return route.fulfill({ json: row(key, 'pending') });
    const count = (polls.get(key) ?? 0) + 1;
    polls.set(key, count);
    const status = options.error ? 'error' : count > readyPolls ? 'ready' : 'pending';
    return route.fulfill({ json: row(key, status) });
  });
  page.route('**/api/summaries', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON() as { sourceType: string; externalId: string };
    const key = `${body.sourceType}:${body.externalId}`;
    started.add(key);
    posts += 1;
    const status = options.error ? 'error' : options.immediateReady ? 'ready' : 'pending';
    return route.fulfill({ json: row(key, status) });
  });

  return { posts: () => posts };
}

type EngagementFixture = {
  likes?: number | null;
  retweets?: number | null;
  replies?: number | null;
  views?: number | null;
};

/** fxtwitter — третья сторона, в тестах только заглушка: реальных запросов нет.
 *  Поля, которых нет в ответе, остаются null; delayMs откладывает ответ. */
function mockEngagement(page: Page, fixture: EngagementFixture = {}, options: { delayMs?: number } = {}) {
  const calls: string[] = [];
  page.route('https://api.fxtwitter.com/**', async (route) => {
    calls.push(route.request().url());
    const tweet = {
      likes: fixture.likes ?? null,
      retweets: fixture.retweets ?? null,
      replies: fixture.replies ?? null,
      views: fixture.views ?? null,
    };
    if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    return route.fulfill({ json: { code: 200, tweet } });
  });
  return { calls: () => calls };
}

const redditGroup = (page: Page) => page.locator('section.rounded').first().locator('section.border-b').first();
const redditColumn = (page: Page) => page.locator('section.rounded').first();
const redditArticle = (page: Page, title: string) => redditColumn(page).locator('article').filter({ hasText: title });
const centerColumn = (page: Page) => page.getByTestId('center-column');
const centerEntries = (page: Page) => page.getByTestId('summary-center-entry');

async function openMockedDashboard(page: Page) {
  const response = page.waitForResponse('**/api/dashboard');
  await page.goto('/');
  await (await response).finished();
  await expect(page.getByRole('heading', { name: 'Agent news' })).toBeVisible();
}

/** Метрики bounding box: высота/ширина карточки и сдвиг соседей по ленте. */
async function boxOf(page: Page, title: string) {
  const box = await redditArticle(page, title).boundingBox();
  if (!box) throw new Error(`нет bounding box у карточки «${title}»`);
  return { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) };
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

test('Reddit: клик не раскрывает карточку, красит её и уводит резюме в центр', async ({ page }) => {
  const viewed = new Set<number>();
  const dashboard = mockDashboard(page, viewed);
  mockSummaries(page, { readyPolls: 0 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMockedDashboard(page);

  const card = redditArticle(page, TITLES.first);
  const before = await boxOf(page, TITLES.first);
  const neighborBefore = await boxOf(page, TITLES.second);
  await expect(card).toHaveClass(/bg-amber-50/);

  await card.getByRole('button').click();

  // Ожидание: бледно-оранжевый фон, высота и позиция не изменились.
  await expect(card).toHaveClass(/bg-orange-100/);
  const waitingEntry = centerEntries(page).filter({ hasText: TITLES.first });
  await expect(waitingEntry).toHaveAttribute('data-phase', 'waiting');
  await expect(waitingEntry.getByText('готовим резюме…')).toBeVisible();
  const afterClick = await boxOf(page, TITLES.first);
  await page.screenshot({ path: test.info().outputPath('desktop-waiting.png'), fullPage: false });

  // Готово: бледно-зелёный, резюме в центре ниже обеих сборок, ссылка на источник.
  await expect(card).toHaveClass(/bg-green-50/, { timeout: 15_000 });
  await expect(waitingEntry).toHaveAttribute('data-phase', 'ready');
  await expect(waitingEntry).toContainText('Reddit · r/opencode');
  await expect(waitingEntry).toContainText('▲ 101 · 💬 11');
  await expect(waitingEntry.getByText(SUMMARY_TEXT)).toBeVisible();
  await expect(waitingEntry.getByRole('link', { name: 'Источник' })).toHaveAttribute(
    'href',
    'https://www.reddit.com/r/opencode/comments/post1/',
  );
  // Блок ниже обеих сборок: OpenRouter и OpenCode Go идут раньше в том же столбце.
  await expect(centerColumn(page).getByText('OpenRouter — новые модели')).toBeVisible();
  await expect(centerColumn(page).getByText('OpenCode Go — модели')).toBeVisible();
  const entriesBox = await centerEntries(page).last().boundingBox();
  const opencodeBox = await centerColumn(page).getByText('OpenCode Go — модели').boundingBox();
  expect(entriesBox!.y, 'блок резюме должен быть ниже сборки OpenCode Go').toBeGreaterThan(opencodeBox!.y);

  // Карточка не раскрылась: ни резюме, ни ссылки внутри неё.
  await expect(card.getByText(SUMMARY_TEXT)).toHaveCount(0);
  await expect(card.getByText('Источник')).toHaveCount(0);

  const afterReady = await boxOf(page, TITLES.first);
  const neighborAfter = await boxOf(page, TITLES.second);
  await page.screenshot({ path: test.info().outputPath('desktop-ready.png'), fullPage: false });

  const metrics = {
    card: { before, afterClick, afterReady },
    neighbor: { before: neighborBefore, afterReady: neighborAfter },
    entryBelowOpencodeGo: { entryY: Math.round(entriesBox!.y), opencodeY: Math.round(opencodeBox!.y) },
  };
  console.log('[summary-center metrics]', JSON.stringify(metrics));
  await test.info().attach('bounding-box-metrics.json', { body: JSON.stringify(metrics, null, 2), contentType: 'application/json' });

  expect(afterClick.height, 'высота карточки при ожидании').toBe(before.height);
  expect(afterReady.height, 'высота карточки после готовности').toBe(before.height);
  expect(afterReady.width, 'ширина карточки').toBe(before.width);
  expect(afterReady.y, 'позиция карточки в ленте').toBe(before.y);
  expect(neighborAfter.y, 'лента не скачет: соседняя карточка на месте').toBe(neighborBefore.y);
  // Прочитанной статья становится только когда резюме готово, и помечаются
  // все строки поста: своя в «дне» (id 1) и своя в «неделе» (id 4).
  expect(dashboard.posted()).toEqual([{ ids: [1, 4] }]);
  await redditGroup(page).getByTitle('кликните чтобы переключить режим').click();
  await expect(redditGroup(page).getByText('топ за неделю')).toBeVisible();
  const weekCard = redditArticle(page, TITLES.first);
  await expect(weekCard).not.toHaveClass(/bg-amber-50/);
  // Та же подсветка готового резюме и на строке соседнего режима.
  await expect(weekCard).toHaveClass(/bg-green-50/);
});

test('несколько кликов: блоки в центре идут стабильно и не дублируются', async ({ page }) => {
  const viewed = new Set<number>();
  mockDashboard(page, viewed);
  const summaries = mockSummaries(page, { immediateReady: true });
  mockEngagement(page, { likes: 1234, retweets: 5, replies: 3 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMockedDashboard(page);

  await redditArticle(page, TITLES.first).getByRole('button').click();
  await expect(centerEntries(page)).toHaveCount(1);

  const firstEntry = centerEntries(page).first();
  const firstBoxBefore = await firstEntry.boundingBox();

  // Второй блок — из правой колонки: порядок центра общий для обеих сторон.
  await page.locator('section.rounded').nth(2).locator('article').filter({ hasText: TITLES.tweet }).getByRole('button').click();
  await expect(centerEntries(page)).toHaveCount(2);

  // Новый блок встаёт в конец: первый не перескакивает.
  await expect(centerEntries(page).nth(0).getByText(TITLES.first)).toBeVisible();
  await expect(centerEntries(page).nth(1)).toHaveAttribute('data-phase', 'ready');
  // Текст твита содержит заголовок первой строкой — сверяем заголовок блока.
  await expect(centerEntries(page).nth(1).getByRole('heading', { name: TITLES.tweet })).toBeVisible();
  const firstBoxAfter = await firstEntry.boundingBox();
  expect(Math.round(firstBoxAfter!.y), 'уже прочитанный блок не двигается').toBe(Math.round(firstBoxBefore!.y));

  // Повторный клик по готовому блоку не создаёт второй и не ходит на сервер.
  await redditArticle(page, TITLES.first).getByRole('button').click();
  await expect(centerEntries(page)).toHaveCount(2);
  expect(summaries.posts(), 'один POST на материал').toBe(2);

  await page.screenshot({ path: test.info().outputPath('desktop-multiple.png'), fullPage: true });
});

test('✓ помечает только непрочитанные строки видимого топа и их копии в соседнем топе', async ({ page }) => {
  const viewed = new Set([2, 5]);
  const dashboard = mockDashboard(page, viewed, () => {
    const data = dashboardFixture(viewed);
    const modes = data.reddit[0].itemsByMode;
    modes.top_week[2] = redditItem(6, 4, 'Only this week', false);
    modes.new.push(redditItem(7, 1, TITLES.first, false));
    return data;
  });
  await openMockedDashboard(page);

  const group = redditGroup(page);
  const mark = group.getByTitle('пометить прочитанными посты, видимые в текущем режиме');
  await mark.click();
  await expect.poll(dashboard.posted).toEqual([{ ids: [1, 3, 4] }]);
  await expect(group.locator('article.bg-amber-50')).toHaveCount(0);
  await mark.click();
  const cycle = group.getByTitle('кликните чтобы переключить режим');
  await cycle.click();
  await expect(group.locator('article.bg-amber-50')).toContainText('Only this week');
  await cycle.click();
  await expect(group.locator('article.bg-amber-50')).toContainText(TITLES.first);
  expect(dashboard.posted()).toHaveLength(1);
});

test('Ctrl-R сбрасывает подсветку и блоки, прочитанность остаётся с сервера', async ({ page }) => {
  const viewed = new Set<number>();
  mockDashboard(page, viewed);
  mockSummaries(page, { immediateReady: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMockedDashboard(page);

  const card = redditArticle(page, TITLES.first);
  await card.getByRole('button').click();
  await expect(card).toHaveClass(/bg-green-50/);
  await expect(centerEntries(page)).toHaveCount(1);

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Agent news' })).toBeVisible();

  await expect(centerEntries(page)).toHaveCount(0);
  const reloaded = redditArticle(page, TITLES.first);
  await expect(reloaded).not.toHaveClass(/bg-orange-100|bg-green-50|bg-amber-50/);
});

test('ошибка резюме: текст в центре, карточка не прочитана и без зелёного', async ({ page }) => {
  const viewed = new Set<number>();
  const dashboard = mockDashboard(page, viewed);
  const summaries = mockSummaries(page, { error: 'провайдер недоступен' });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMockedDashboard(page);

  const card = redditArticle(page, TITLES.first);
  await card.getByRole('button').click();

  const failedEntry = centerEntries(page).filter({ hasText: TITLES.first });
  await expect(failedEntry).toHaveAttribute('data-phase', 'error');
  await expect(failedEntry.getByText('не удалось: провайдер недоступен')).toBeVisible();

  // Ни зеленого, ни прочитанности: статья осталась «новой».
  await expect(card).not.toHaveClass(/bg-green-50/);
  await expect(card).toHaveClass(/bg-amber-50/);
  expect(dashboard.posted(), 'при ошибке POST /viewed не отправляется').toEqual([]);
  await page.screenshot({ path: test.info().outputPath('desktop-error.png'), fullPage: false });

  // «повторить» перезапускает генерацию того же блока.
  await failedEntry.getByRole('button', { name: 'повторить' }).click();
  await expect(failedEntry).toHaveAttribute('data-phase', 'error');
  expect(summaries.posts()).toBe(2);
  expect(dashboard.posted()).toEqual([]);
});

test('X: клик по твиту даёт оранжевый → зелёный, полный текст и счётчики', async ({ page }) => {
  const viewed = new Set<number>();
  const dashboard = mockDashboard(page, viewed);
  // Первый поллинг GET отдаёт готовое — успеваем застать оранжевое ожидание.
  mockSummaries(page, { readyPolls: 1 });
  const engagement = mockEngagement(page, { likes: 1200, retweets: 5, replies: 3, views: null });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMockedDashboard(page);

  const xArticle = page.locator('section.rounded').nth(2).locator('article').filter({ hasText: TITLES.tweet });
  const before = await xArticle.boundingBox();
  await xArticle.getByRole('button').click();

  await expect(xArticle).toHaveClass(/bg-orange-100/);
  const entry = centerEntries(page).filter({ hasText: TITLES.tweet });
  await expect(entry).toHaveAttribute('data-phase', 'waiting');
  await page.screenshot({ path: test.info().outputPath('desktop-x-waiting.png'), fullPage: false });

  await expect(xArticle).toHaveClass(/bg-green-50/, { timeout: 15_000 });
  const after = await xArticle.boundingBox();
  await expect(entry).toHaveAttribute('data-phase', 'ready');
  await expect(entry).toContainText('X · opencode');
  // Лайки — в формате карточки, ответы/репосты — из fxtwitter; просмотров в
  // ответе нет, поэтому «👁 0» не рисуется.
  await expect(entry).toContainText('❤ 1,234К · 🔁 5 · 💬 3');
  await expect(entry).not.toContainText('👁');
  await expect(entry.getByRole('link', { name: 'Источник' })).toHaveAttribute('href', 'https://x.com/i/status/5001');
  await expect(entry.getByText(SUMMARY_TEXT)).toBeVisible();

  // Полный многострочный текст твита доступен в блоке, но не раздувает его.
  const body = entry.getByTestId('summary-center-body');
  await expect(body).not.toHaveAttribute('open');
  await expect(body.getByText('текст твита')).toBeVisible();
  const collapsedBox = await entry.boundingBox();
  await body.locator('summary').click();
  await expect(body).toHaveAttribute('open');
  await expect(body.getByText('Third line of the tweet body')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('desktop-x-ready.png'), fullPage: false });

  // Карточка твита при этом не раскрылась и высоту не меняла.
  await expect(xArticle.getByText('Second line of the tweet body')).toHaveCount(0);

  const metrics = {
    tweetCard: { beforeHeight: Math.round(before!.height), afterHeight: Math.round(after!.height), beforeY: Math.round(before!.y), afterY: Math.round(after!.y) },
    entry: { collapsedHeight: Math.round(collapsedBox!.height), openedHeight: Math.round((await entry.boundingBox())!.height) },
    engagementRequests: engagement.calls().length,
  };
  console.log('[summary-center X metrics]', JSON.stringify(metrics));
  await test.info().attach('x-bounding-box-metrics.json', { body: JSON.stringify(metrics, null, 2), contentType: 'application/json' });

  expect(Math.round(after!.height), 'высота карточки твита').toBe(Math.round(before!.height));
  expect(Math.round(after!.y), 'позиция карточки твита').toBe(Math.round(before!.y));
  expect(metrics.entry.openedHeight, 'раскрытый текст не раздувает блок').toBeLessThan(collapsedBox!.height + 120);
  expect(dashboard.posted()).toEqual([{ ids: [1001] }]);
});

test('X: неизвестные счётчики не показываются нулями', async ({ page }) => {
  const viewed = new Set<number>();
  mockDashboard(page, viewed);
  mockSummaries(page, { immediateReady: true });
  // Зеркальная строка: лайков в ленте нет, fxtwitter тоже ничего не знает.
  mockEngagement(page, {});
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMockedDashboard(page);

  await page.locator('section.rounded').nth(2).locator('article').filter({ hasText: TITLES.mirror }).getByRole('button').click();

  const entry = centerEntries(page).filter({ hasText: TITLES.mirror });
  await expect(entry).toHaveAttribute('data-phase', 'ready');
  await expect(entry.getByText(SUMMARY_TEXT)).toBeVisible();
  // Ни лайков, ни ответов, ни просмотров — строки статистики нет вообще.
  await expect(entry).not.toContainText('❤');
  await expect(entry).not.toContainText('💬');
  await expect(entry).not.toContainText('👁');
  await expect(entry).not.toContainText('· 0');
});

test('повторный клик во время генерации не запускает второй запрос', async ({ page }) => {
  const viewed = new Set<number>();
  mockDashboard(page, viewed);
  // Готово только после второго поллинга — успеваем кликнуть ещё раз в ожидании.
  const summaries = mockSummaries(page, { readyPolls: 1 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMockedDashboard(page);

  const card = redditArticle(page, TITLES.first);
  await card.getByRole('button').click();
  await expect(card).toHaveClass(/bg-orange-100/);
  await expect(centerEntries(page)).toHaveCount(1);

  await card.getByRole('button').click();
  await expect(centerEntries(page)).toHaveCount(1);
  expect(summaries.posts(), 'второй клик в ожидании не создаёт новый POST').toBe(1);

  await expect(card).toHaveClass(/bg-green-50/, { timeout: 15_000 });
  expect(summaries.posts()).toBe(1);
  await expect(centerEntries(page)).toHaveCount(1);
});

test('X: лайки из fxtwitter подставляются, когда в ленте score пустой', async ({ page }) => {
  const viewed = new Set<number>();
  mockDashboard(page, viewed);
  mockSummaries(page, { immediateReady: true });
  // У зеркальной строки лайков в ленте нет — их знает только fxtwitter.
  mockEngagement(page, { likes: 7, replies: 2 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMockedDashboard(page);

  await page
    .locator('section.rounded')
    .nth(2)
    .locator('article')
    .filter({ hasText: TITLES.mirror })
    .getByRole('button')
    .click();

  const entry = centerEntries(page).filter({ hasText: TITLES.mirror });
  await expect(entry).toHaveAttribute('data-phase', 'ready');
  await expect(entry).toContainText('❤ 7 · 💬 2');
});

test('открытый текст твита и прокрутка переживают готовность и приход счётчиков', async ({ page }) => {
  const viewed = new Set<number>();
  mockDashboard(page, viewed);
  // Готово на первом поллинге, счётчики приходят позже — блок обновится дважды.
  mockSummaries(page, { readyPolls: 0, summaryText: LONG_SUMMARY });
  mockEngagement(page, { retweets: 5, replies: 3 }, { delayMs: 4_000 });
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMockedDashboard(page);

  await page.locator('section.rounded').nth(2).locator('article').filter({ hasText: TITLES.tweet }).getByRole('button').click();

  const entry = centerEntries(page).filter({ hasText: TITLES.tweet });
  await expect(entry).toHaveAttribute('data-phase', 'waiting');
  // Оператор раскрывает текст твита ещё до готовности резюме.
  const body = entry.getByTestId('summary-center-body');
  await body.locator('summary').click();
  await expect(body).toHaveAttribute('open');

  await expect(entry).toHaveAttribute('data-phase', 'ready');
  await expect(body).toHaveAttribute('open');
  await expect(body.getByText('Third line of the tweet body')).toBeVisible();

  // Прокручиваем длинное резюме и ждём счётчики: блок не пересоздаётся.
  const summaryText = entry.getByTestId('summary-center-summary');
  await summaryText.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  const scrolled = await summaryText.evaluate((node) => node.scrollTop);
  expect(scrolled, 'резюме действительно прокручено').toBeGreaterThan(0);

  await expect(entry).toContainText('🔁 5');
  await expect(body).toHaveAttribute('open');
  const scrollAfter = await summaryText.evaluate((node) => node.scrollTop);
  expect(scrollAfter, 'прокрутка пользователя сохранена').toBe(scrolled);

  await page.screenshot({ path: test.info().outputPath('desktop-x-details-open.png'), fullPage: false });
});

test('@mobile мобильная раскладка: высота карточки стабильна, центр без горизонтального скролла', async ({ page }) => {
  const viewed = new Set<number>();
  mockDashboard(page, viewed);
  mockSummaries(page, { immediateReady: true, summaryText: LONG_SUMMARY });
  await openMockedDashboard(page);

  const card = redditArticle(page, TITLES.first);
  const before = await card.boundingBox();
  await card.getByRole('button').click();

  const entry = centerEntries(page).filter({ hasText: TITLES.first });
  await expect(entry).toHaveAttribute('data-phase', 'ready');

  const after = await card.boundingBox();
  const textBox = await entry.getByText(/Абзац 1:/).boundingBox();
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  await page.screenshot({ path: test.info().outputPath('mobile-ready.png'), fullPage: true });

  const metrics = {
    card: { before: { height: Math.round(before!.height) }, after: { height: Math.round(after!.height) } },
    longSummaryText: { height: Math.round(textBox!.height) },
    viewport: overflow,
  };
  console.log('[summary-center mobile metrics]', JSON.stringify(metrics));
  await test.info().attach('mobile-metrics.json', { body: JSON.stringify(metrics, null, 2), contentType: 'application/json' });

  expect(Math.round(after!.height), 'высота карточки на мобильной ширине').toBe(Math.round(before!.height));
  // Длинный текст прокручивается внутри блока, а не растягивает страницу.
  expect(textBox!.height).toBeLessThanOrEqual(290);
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);
});
