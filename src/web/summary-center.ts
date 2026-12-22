/** Клиентское состояние «резюме в центре»: клик по карточке лишь подсвечивает
 *  её и просит резюме у сервера, а готовый русский текст живёт блоком в
 *  центральном столбце. Всё это память страницы: Ctrl-R возвращает карточки
 *  к обычному виду и убирает блоки. */

import type { ItemSummary } from './summary';

export type SummarySourceType = 'reddit' | 'x_rss';
export type SummaryPhase = 'waiting' | 'ready' | 'error';

/** Счётчики твита из fxtwitter: третья сторона отдаёт их не всегда, поэтому
 *  неизвестное — `null`, а не ноль. */
export interface TweetEngagement {
  likes: number | null;
  retweets: number | null;
  replies: number | null;
  views: number | null;
}

/** Всё, что карточка уже знает о материале; тот же снимок показывается в центре. */
export interface SummarySubject {
  sourceType: SummarySourceType;
  externalId: string;
  /** «Reddit · r/opencode», «X · opencode». */
  sourceLabel: string;
  title: string;
  /** Полный текст X-поста: в заголовке гостевого API только первая строка. */
  body: string | null;
  score: number | null;
  commentsCount: number | null;
  url: string;
}

export interface SummaryCenterEntry extends SummarySubject {
  /** Stable client-side key for reconcile: блок обновляется на месте. */
  id: string;
  phase: SummaryPhase;
  summary: string | null;
  error: string | null;
  /** Приходит отдельным запросом к fxtwitter и дописывается по ключу. */
  engagement: TweetEngagement | null;
}

export type SummaryOutcome =
  | { status: 'ready'; summary: string | null }
  | { status: 'error'; error: string };

export const summaryKey = (subject: Pick<SummarySubject, 'sourceType' | 'externalId'>): string =>
  `${subject.sourceType}:${subject.externalId}`;

/** Новый блок встаёт в конец: уже прочитанные блоки не перескакивают.
 *  Для готового или ожидающего блока возвращаем тот же массив: новый запрос не нужен. */
export function beginEntry(entries: SummaryCenterEntry[], subject: SummarySubject): SummaryCenterEntry[] {
  const key = summaryKey(subject);
  const existing = entries.find((entry) => summaryKey(entry) === key);
  if (!existing) {
    return [...entries, { ...subject, id: key, phase: 'waiting', summary: null, error: null, engagement: null }];
  }
  if (existing.phase !== 'error') return entries;
  // Счётчики твита при повторе не теряем: они от другого источника и уже загружены.
  return entries.map((entry) =>
    summaryKey(entry) === key ? { ...entry, ...subject, phase: 'waiting', summary: null, error: null } : entry,
  );
}

/** Финальный исход приходит по ключу: чужие блоки не перерисовываются. */
export function settleEntry(entries: SummaryCenterEntry[], key: string, outcome: SummaryOutcome): SummaryCenterEntry[] {
  return entries.map((entry) => {
    if (summaryKey(entry) !== key) return entry;
    if (outcome.status === 'ready') return { ...entry, phase: 'ready', summary: outcome.summary, error: null };
    return { ...entry, phase: 'error', summary: null, error: outcome.error };
  });
}

/** Счётчики твита приходят позже резюме: обновляем только свой блок. */
export function settleEngagement(entries: SummaryCenterEntry[], key: string, engagement: TweetEngagement): SummaryCenterEntry[] {
  return entries.map((entry) => (summaryKey(entry) === key ? { ...entry, engagement } : entry));
}

/** Подсветка карточек живёт отдельно от списка блоков: очистка меняет только
 *  блоки, а waiting/error/ready обеих колонок остаются как были. */
export type SummaryPhases = Record<string, SummaryPhase>;

export function phaseOf(phases: SummaryPhases, subject: Pick<SummarySubject, 'sourceType' | 'externalId'>): SummaryPhase | null {
  return phases[summaryKey(subject)] ?? null;
}

export function withPhase(
  phases: SummaryPhases,
  subject: Pick<SummarySubject, 'sourceType' | 'externalId'>,
  phase: SummaryPhase,
): SummaryPhases {
  return { ...phases, [summaryKey(subject)]: phase };
}

/** Запуск сравниваем по ссылке, поколение центра меняется только при очистке. */
export interface SummaryRun {
  readonly key: string;
  readonly generation: number;
}

export interface SummaryRuns {
  start(key: string): SummaryRun;
  /** Ответ последнего запуска ключа: он вправе доработать подсветку карточки.
   *  Поколение здесь не проверяется — иначе очистка во время ожидания
   *  оставила бы карточку оранжевой навсегда. */
  isCurrent(run: SummaryRun): boolean;
  /** Ответ актуален и для центра: блок этого поколения ещё не очищен. */
  isBlockCurrent(run: SummaryRun): boolean;
  /** Очистка центра: блоки прежнего поколения больше не принимаются, а
   *  запущенные запросы доживают до подсветки — вечного ожидания не будет. */
  clearCenter(): void;
}

export function createSummaryRuns(): SummaryRuns {
  const latest = new Map<string, SummaryRun>();
  let generation = 0;
  const isCurrent = (run: SummaryRun): boolean => latest.get(run.key) === run;

  return {
    start(key) {
      const run = { key, generation };
      latest.set(key, run);
      return run;
    },
    isCurrent,
    isBlockCurrent(run) {
      return isCurrent(run) && run.generation === generation;
    },
    clearCenter() {
      generation += 1;
    },
  };
}

/** Фон карточки: бледно-оранжевый — резюме готовится, бледно-зелёный — готово.
 *  Всегда ровно один класс фона, иначе конфликтующие bg-* решает порядок в CSS. */
export function cardTone(phase: SummaryPhase | null, unread: boolean): string {
  if (phase === 'waiting') return 'bg-orange-100';
  if (phase === 'ready') return 'bg-green-50';
  return unread ? 'bg-amber-50' : 'hover:bg-gray-50';
}

export interface SummaryTransport {
  get(sourceType: SummarySourceType, externalId: string): Promise<ItemSummary | null>;
  request(sourceType: SummarySourceType, externalId: string): Promise<ItemSummary>;
}

export interface SummaryWaitOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const POLL_INTERVAL_MS = 2_500;
const WAIT_TIMEOUT_MS = 120_000;

/** Готовый или окончательно сбойный исход строки; null — ещё готовится. */
function finalOutcome(row: ItemSummary | null): SummaryOutcome | null {
  if (row?.status === 'ready') return { status: 'ready', summary: row.summary };
  if (row?.status === 'error') return { status: 'error', error: row.error ?? 'неизвестная ошибка' };
  return null;
}

/** GET кэша → POST, если готового нет (он же повтор для строк, зависших после
 *  рестарта) → поллинг GET. Сетевые сбои и таймаут тоже приходят как error:
 *  карточка при ошибке прочитанной не помечается. */
export async function waitForSummary(
  subject: Pick<SummarySubject, 'sourceType' | 'externalId'>,
  transport: SummaryTransport,
  options: SummaryWaitOptions = {},
): Promise<SummaryOutcome> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? WAIT_TIMEOUT_MS;
  const { sourceType, externalId } = subject;

  try {
    let row = await transport.get(sourceType, externalId);
    if (row?.status !== 'ready') row = await transport.request(sourceType, externalId);
    const immediate = finalOutcome(row);
    if (immediate) return immediate;

    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      await sleep(pollIntervalMs);
      const polled = finalOutcome(await transport.get(sourceType, externalId));
      if (polled) return polled;
    }
  } catch (cause) {
    return { status: 'error', error: cause instanceof Error ? cause.message : String(cause) };
  }
  return { status: 'error', error: 'превышено время ожидания' };
}
