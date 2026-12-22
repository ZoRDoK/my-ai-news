import { describe, expect, it } from 'vitest';
import type { ItemSummary } from './summary';
import {
  beginEntry,
  cardTone,
  createSummaryRuns,
  phaseOf,
  settleEngagement,
  settleEntry,
  summaryKey,
  waitForSummary,
  withPhase,
  type SummaryCenterEntry,
  type SummarySubject,
  type SummaryTransport,
} from './summary-center';

const subject = (externalId: string, patch: Partial<SummarySubject> = {}): SummarySubject => ({
  sourceType: 'reddit',
  externalId,
  sourceLabel: 'Reddit · r/opencode',
  title: `English title ${externalId}`,
  body: null,
  score: 120,
  commentsCount: 12,
  url: `https://www.reddit.com/r/opencode/comments/${externalId}`,
  ...patch,
});

const entry = (externalId: string, phase: SummaryCenterEntry['phase']): SummaryCenterEntry => ({
  ...subject(externalId),
  id: summaryKey(subject(externalId)),
  phase,
  summary: phase === 'ready' ? 'Резюме на русском.' : null,
  error: phase === 'error' ? 'провайдер недоступен' : null,
  engagement: null,
});

const row = (status: ItemSummary['status'], patch: Partial<ItemSummary> = {}): ItemSummary => ({
  sourceType: 'reddit',
  externalId: 't3_test',
  status,
  summary: status === 'ready' ? 'Резюме на русском.' : null,
  error: status === 'error' ? 'провайдер недоступен' : null,
  model: 'test-model',
  updatedAt: '2026-10-29T00:00:00.000Z',
  ...patch,
});

describe('блоки резюме в центре', () => {
  it('новый клик добавляет блок в конец и не сдвигает уже готовые', () => {
    const first = beginEntry([], subject('t3_one'));
    const second = beginEntry(first, subject('t3_two'));

    expect(second.map((item) => item.externalId)).toEqual(['t3_one', 't3_two']);
    expect(second[0].phase).toBe('waiting');
    expect(summaryKey(second[1])).toBe('reddit:t3_two');
  });

  it('повторный клик по ожидающему или готовому блоку ничего не меняет', () => {
    const waiting = beginEntry([], subject('t3_one'));
    expect(beginEntry(waiting, subject('t3_one'))).toBe(waiting);

    const ready = settleEntry(waiting, 'reddit:t3_one', { status: 'ready', summary: 'Резюме на русском.' });
    expect(beginEntry(ready, subject('t3_one'))).toBe(ready);
    expect(ready[0]).toMatchObject({ phase: 'ready', summary: 'Резюме на русском.', error: null });
  });

  it('клик по блоку с ошибкой перезапускает его на месте, порядок сохраняется', () => {
    const failed = settleEntry(beginEntry([], subject('t3_one')), 'reddit:t3_one', { status: 'error', error: 'провайдер недоступен' });
    const retried = beginEntry(failed, subject('t3_one', { score: 130 }));

    expect(retried).toHaveLength(1);
    expect(retried[0]).toMatchObject({ phase: 'waiting', error: null, summary: null, score: 130 });
  });

  it('пост и твит с одним externalId запускаются и завершаются независимо', () => {
    const tweet = subject('same', { sourceType: 'x_rss' });
    const entries = beginEntry(beginEntry([], subject('same')), tweet);
    expect(entries.map((item) => item.id)).toEqual(['reddit:same', 'x_rss:same']);
    expect(beginEntry(entries, tweet)).toBe(entries);

    const settled = settleEntry(entries, 'reddit:same', { status: 'ready', summary: 'Готово.' });

    expect(settled[0]).toMatchObject({ phase: 'ready', summary: 'Готово.' });
    expect(settled[1]).toMatchObject({ phase: 'waiting', summary: null });
  });

  it('ошибка заменяет готовый текст, а не оставляет старый', () => {
    const ready = [entry('t3_one', 'ready')];
    const failed = settleEntry(ready, 'reddit:t3_one', { status: 'error', error: 'превышено время ожидания' });

    expect(failed[0]).toMatchObject({ phase: 'error', summary: null, error: 'превышено время ожидания' });
  });

  it('счётчики твита дописываются в свой блок и переживают повтор', () => {
    const entries = [{ ...entry('x_1', 'waiting'), sourceType: 'x_rss' as const }, entry('x_1', 'waiting')];
    const engagement = { likes: null, retweets: 5, replies: 3, views: null };
    const settled = settleEngagement(entries, 'x_rss:x_1', engagement);

    expect(settled[0].engagement).toEqual(engagement);
    expect(settled[1].engagement).toBeNull();

    const failed = settleEntry(settled, 'x_rss:x_1', { status: 'error', error: 'провайдер недоступен' });
    expect(failed[0]).toMatchObject({ phase: 'error', engagement });
    const retried = beginEntry(failed, subject('x_1', { sourceType: 'x_rss' }));
    expect(retried[0]).toMatchObject({ phase: 'waiting', engagement });
  });
});

describe('очистка центра', () => {
  it('не отменяет запущенные запросы, но блоки прежнего поколения больше не принимает', () => {
    const runs = createSummaryRuns();
    const waiting = runs.start('reddit:t3_waiting');
    const failed = runs.start('x_rss:t3_failed');
    const ready = runs.start('reddit:t3_ready');
    runs.clearCenter();

    // Ожидание и ошибка не отменяются: очистка не трогает колонки, а поздний
    // ответ доводит подсветку до конца — вечного ожидания не будет.
    expect(runs.isCurrent(waiting)).toBe(true);
    expect(runs.isCurrent(failed)).toBe(true);
    expect(runs.isCurrent(ready)).toBe(true);
    // А центр прежнего поколения блоки уже не принимает.
    expect(runs.isBlockCurrent(waiting)).toBe(false);
    expect(runs.isBlockCurrent(ready)).toBe(false);
  });

  it('повторный клик после очистки снова добавляет блок и получает новый запуск', () => {
    const runs = createSummaryRuns();
    const cleared = runs.start('reddit:t3_one');
    runs.clearCenter();

    const entries = beginEntry([], subject('t3_one'));
    expect(entries[0]).toMatchObject({ id: 'reddit:t3_one', phase: 'waiting', summary: null });

    const fresh = runs.start('reddit:t3_one');
    expect(runs.isCurrent(fresh)).toBe(true);
    expect(runs.isBlockCurrent(fresh)).toBe(true);
    expect(runs.isCurrent(cleared)).toBe(false);
    expect(runs.isBlockCurrent(cleared)).toBe(false);
  });
});

describe('подсветка карточек', () => {
  it('withPhase пишет фазу по ключу источника, phaseOf читает последнюю и не находит чужую', () => {
    const waiting = withPhase({}, subject('t3_one'), 'waiting');
    const phases = withPhase(waiting, subject('t3_one'), 'ready');

    expect(phaseOf(phases, subject('t3_one'))).toBe('ready');
    expect(phaseOf(withPhase(phases, subject('t3_one'), 'error'), subject('t3_one'))).toBe('error');
    expect(phaseOf(phases, subject('t3_two'))).toBeNull();
  });
});

describe('актуальность запусков', () => {
  it('повтор того же ключа отменяет прежний запуск, соседний ключ не задет', () => {
    const runs = createSummaryRuns();
    const first = runs.start('reddit:t3_a');
    const other = runs.start('reddit:t3_b');
    const second = runs.start('reddit:t3_a');

    expect(runs.isCurrent(first)).toBe(false);
    expect(runs.isCurrent(second)).toBe(true);
    expect(runs.isCurrent(other)).toBe(true);
    expect(runs.isBlockCurrent(other)).toBe(true);
  });

  it('после очистки блок принимает запуск нового поколения, а прежний — нет', () => {
    const runs = createSummaryRuns();
    const stale = runs.start('x_rss:1');
    runs.clearCenter();
    const fresh = runs.start('x_rss:1');

    expect(runs.isBlockCurrent(stale)).toBe(false);
    expect(runs.isBlockCurrent(fresh)).toBe(true);
  });
});

describe('фон карточки', () => {
  it('ожидание — бледно-оранжевый, готово — бледно-зелёный', () => {
    expect(cardTone('waiting', true)).toBe('bg-orange-100');
    expect(cardTone('waiting', false)).toBe('bg-orange-100');
    expect(cardTone('ready', true)).toBe('bg-green-50');
    expect(cardTone('ready', false)).toBe('bg-green-50');
  });

  it('ошибка не красит карточку: остаётся обычная подсветка по прочитанности', () => {
    expect(cardTone('error', true)).toBe('bg-amber-50');
    expect(cardTone('error', false)).toBe('hover:bg-gray-50');
    expect(cardTone(null, false)).toBe('hover:bg-gray-50');
  });
});

/** Ответы по порядку вызовов; последний повторяется, пока тест не кончится. */
function transport(sequence: (ItemSummary | null)[], calls: string[], options: { requestError?: Error } = {}): SummaryTransport {
  let index = 0;
  const next = () => sequence[Math.min(index++, sequence.length - 1)] ?? null;
  return {
    async get(_sourceType, externalId) {
      calls.push(`GET ${externalId}`);
      return next();
    },
    async request(_sourceType, externalId) {
      calls.push(`POST ${externalId}`);
      if (options.requestError) throw options.requestError;
      return next() ?? row('pending');
    },
  };
}

describe('получение резюме', () => {
  it('готовое из кэша отдаётся без POST', async () => {
    const calls: string[] = [];
    const outcome = await waitForSummary({ sourceType: 'reddit', externalId: 't3_test' }, transport([row('ready')], calls));

    expect(outcome).toEqual({ status: 'ready', summary: 'Резюме на русском.' });
    expect(calls).toEqual(['GET t3_test']);
  });

  it('404 → POST → поллинг: ровно один POST, сон по интервалу опроса', async () => {
    const calls: string[] = [];
    const sleeps: number[] = [];
    const outcome = await waitForSummary(
      { sourceType: 'reddit', externalId: 't3_test' },
      transport([null, row('pending'), row('pending'), row('ready')], calls),
      { sleep: async (ms) => void sleeps.push(ms), now: () => Date.now() },
    );

    expect(outcome).toEqual({ status: 'ready', summary: 'Резюме на русском.' });
    expect(calls).toEqual(['GET t3_test', 'POST t3_test', 'GET t3_test', 'GET t3_test']);
    expect(sleeps).toEqual([2_500, 2_500]);
  });

  it('серверный error приходит как ошибка, а не как пустое резюме', async () => {
    const calls: string[] = [];
    const outcome = await waitForSummary({ sourceType: 'x_rss', externalId: '123' }, transport([row('error', { summary: null })], calls));

    expect(outcome).toEqual({ status: 'error', error: 'провайдер недоступен' });
  });

  it('сетевая ошибка POST превращается в ошибку с текстом причины', async () => {
    const calls: string[] = [];
    const outcome = await waitForSummary(
      { sourceType: 'reddit', externalId: 't3_test' },
      transport([null], calls, { requestError: new Error('summary POST HTTP 502') }),
    );

    expect(outcome).toEqual({ status: 'error', error: 'summary POST HTTP 502' });
  });

  it('сбой сети во время поллинга не виснет, а превращается в ошибку', async () => {
    const calls: string[] = [];
    let poll = 0;
    const transport: SummaryTransport = {
      async get(_sourceType, externalId) {
        calls.push(`GET ${externalId}`);
        poll += 1;
        if (poll === 1) return null;
        throw new Error('summary GET HTTP 502');
      },
      async request(_sourceType, externalId) {
        calls.push(`POST ${externalId}`);
        return row('pending');
      },
    };

    const outcome = await waitForSummary({ sourceType: 'reddit', externalId: 't3_test' }, transport, {
      sleep: async () => undefined,
      now: () => Date.now(),
    });

    expect(outcome).toEqual({ status: 'error', error: 'summary GET HTTP 502' });
    expect(calls.filter((call) => call.startsWith('POST'))).toHaveLength(1);
  });

  it('вечный pending упирается в таймаут', async () => {
    const calls: string[] = [];
    let clock = 0;
    const outcome = await waitForSummary(
      { sourceType: 'reddit', externalId: 't3_test' },
      transport([row('pending')], calls),
      {
        sleep: async (ms) => void (clock += ms),
        now: () => clock,
        timeoutMs: 5_000,
        pollIntervalMs: 1_000,
      },
    );

    expect(outcome).toEqual({ status: 'error', error: 'превышено время ожидания' });
    expect(calls.filter((call) => call.startsWith('POST'))).toHaveLength(1);
  });
});
