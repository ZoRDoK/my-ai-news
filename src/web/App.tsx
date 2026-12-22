import { createEffect, createResource, createSignal, For, onCleanup, Show } from 'solid-js';
import { createStore, produce, reconcile } from 'solid-js/store';
import SettingsView from './Settings';
import {
  formatFreeModelInputCost,
  modelParameters,
  FREE_MODEL_CATEGORY_LABELS,
  isNewFreeModel,
  type FreeModelItem,
  type FreeModelsSectionData,
} from './free-models';
import { patchGoModelVisibility, type OpencodeGoSectionData } from './opencode-go';
import {
  readRedditMode,
  REDDIT_MODE_LABELS as MODE_LABELS,
  REDDIT_MODES as MODES,
  writeRedditMode,
  type RedditMode,
} from './reddit-mode';
import { fetchItemSummary, requestItemSummary } from './summary';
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
  type SummaryPhase,
  type SummaryPhases,
  type SummaryRun,
  type SummarySourceType,
  type SummarySubject,
  type SummaryTransport,
  type TweetEngagement,
} from './summary-center';

type FeedItem = {
  id: number;
  externalId: string;
  title: string;
  body: string | null;
  url: string;
  score: number | null;
  commentsCount: number | null;
  viewed: boolean;
  publishedAt: string | null;
};

type ModelItem = {
  id: number;
  externalId: string;
  name: string;
  url: string;
  description: string | null;
  contextLength: number | null;
  inputCostPerMillion: number | null;
  createdAtSource: string | null;
};

type RedditGroup = {
  /** Stable client-side key for <For>/reconcile (sourceKey). */
  id?: string;
  sourceKey: string;
  name: string;
  subreddit: string;
  limit: number;
  lastUpdatedAt: string | null;
  lastError: string | null;
  itemsByMode: Record<RedditMode, FeedItem[]>;
};

type Section<T> = {
  /** Stable client-side key for <For>/reconcile (sourceKey). */
  id?: string;
  sourceKey: string | null;
  lastUpdatedAt: string | null;
  lastError: string | null;
  items: T[];
};

type Alert = {
  /** Stable client-side key for <For>/reconcile (sourceKey). */
  id?: string;
  sourceKey: string;
  label: string;
  ageMinutes: number | null;
  detail: string;
};

type Dashboard = {
  reddit: RedditGroup[];
  openrouter: Section<ModelItem>;
  openrouterFree: FreeModelsSectionData;
  opencodeGo: OpencodeGoSectionData;
  x: Section<FeedItem>[];
  github: Section<FeedItem>;
  alerts: Alert[];
};

/** reconcile с key: 'id' требует id на каждом уровне массивов: строки его уже
 *  несут (feed_items.id), а группы/секции/алерты — нет. */
function withRowIds(data: Dashboard): Dashboard {
  return {
    ...data,
    reddit: data.reddit.map((group) => ({ ...group, id: group.sourceKey })),
    x: data.x.map((section) => ({ ...section, id: section.sourceKey ?? 'x' })),
    alerts: data.alerts.map((alert) => ({ ...alert, id: alert.sourceKey })),
  };
}

const extractTweetId = (url: string): string | null => {
  const m = url.match(/status\/(\d+)/);
  return m ? m[1] : null;
};

/** Счётчики твита для блока в центре (прежнее поведение карточки X).
 *  Поля, которых нет в ответе, остаются null: нулём неизвестное не выдаём. */
const fetchTweetEngagement = async (tweetId: string): Promise<TweetEngagement | null> => {
  try {
    const res = await fetch(`https://api.fxtwitter.com/status/${tweetId}`);
    if (!res.ok) return null;
    const data = await res.json();
    if (data.code !== 200) return null;
    return {
      likes: data.tweet.likes ?? null,
      retweets: data.tweet.retweets ?? null,
      replies: data.tweet.replies ?? null,
      views: data.tweet.views ?? null,
    };
  } catch (error) {
    // Third-party endpoint; the UI simply omits engagement when it is down.
    console.warn('[web] fxtwitter engagement failed', tweetId, error);
    return null;
  }
};

const stripHtml = (html: string) =>
  html.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").trim();

const fetchDashboard = async (): Promise<Dashboard> => {
  const response = await fetch('/api/dashboard');
  if (!response.ok) throw new Error(`Dashboard request failed: ${response.status}`);
  return response.json();
};

const formatAlertAge = (minutes: number | null) => {
  if (minutes == null) return 'никогда';
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ч`;
  return `${Math.floor(hours / 24)} д`;
};

const timeAgo = (iso: string | null) => {
  if (!iso) return 'ещё не обновлялось';
  const diffMs = Date.now() - new Date(iso).getTime();
  const minutes = Math.max(0, Math.floor(diffMs / 60_000));
  if (minutes < 1) return 'обновлено только что';
  if (minutes < 60) return `обновлено ${minutes} мин назад`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `обновлено ${hours} ч назад`;
  return `обновлено ${Math.floor(hours / 24)} д назад`;
};

const formatCost = (value: number | null) => {
  if (value === null || Number.isNaN(value)) return '—';
  if (value === 0) return '$0';
  if (value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 1) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(2)}`;
};

/** $15 → «$15», $1.2 → «$1.20», $2.501 → «$2.501», $0.1307 → «$0.1307»; null → null. */
const formatUsd = (value: number | null): string | null => {
  if (value == null || Number.isNaN(value)) return null;
  const digits = Math.abs(value) >= 1 ? 3 : 4;
  let text = value.toFixed(digits).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  // Дробную часть держим минимум с двумя знаками, как на странице-источнике.
  const dot = text.indexOf('.');
  if (dot !== -1 && text.length - dot < 3) text = text.padEnd(dot + 3, '0');
  return `$${text}`;
};

const formatCount = (value: number | null): string | null => {
  if (value == null) return null;
  if (value < 1_000) return value.toLocaleString('ru-RU');
  return `${(value / 1_000).toLocaleString('ru-RU', { maximumFractionDigits: 3, useGrouping: false })}К`;
};

const formatContext = (value: number | null) => {
  if (!value) return '—';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
};

function formatPublished(iso: string | null) {
  if (!iso) return '';
  const diffMs = Date.now() - new Date(iso).getTime();
  const totalMinutes = Math.max(0, Math.floor(diffMs / 60_000));
  if (totalMinutes < 1) return 'только что';
  if (totalMinutes < 60) return `${totalMinutes} мин`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return `${hours}:${String(minutes).padStart(2, '0')}`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  if (remHours === 0) return `${days} д`;
  return `${days} д ${remHours} ч`;
}

function Updated(props: { at: string | null; error?: string | null; hint?: string }) {
  return (
    <div class="mt-2 text-[11px] text-gray-300" title={props.error ?? undefined}>
      {timeAgo(props.at)}
      <Show when={props.hint}> · {props.hint}</Show>
      <Show when={props.error}> · ошибка последней попытки</Show>
    </div>
  );
}


/** Центральный столбец: резюме запрошенных карточек. Живёт только в памяти
 *  страницы, поэтому Ctrl-R возвращает карточки к обычному виду и убирает блоки. */
function SummaryCenter(props: {
  entries: SummaryCenterEntry[];
  onRetry: (entry: SummaryCenterEntry) => void;
  onClear: () => void;
}) {
  /** Метрики как на карточке: Reddit — сырые числа, X — лайки в формате карточки,
   *  а догруженные fxtwitter ответы/репосты/просмотры только когда известны. */
  const stats = (entry: SummaryCenterEntry) => {
    const parts: string[] = [];
    if (entry.sourceType === 'reddit') {
      parts.push(`▲ ${entry.score ?? 0}`, `💬 ${entry.commentsCount ?? 0}`);
      return parts.join(' · ');
    }

    // У зеркальных X-строк лайков в ленте нет: тогда берём их из fxtwitter.
    const engagement = entry.engagement;
    const likes = entry.score ?? engagement?.likes ?? null;
    if (likes !== null) parts.push(`❤ ${formatCount(likes)}`);
    if (engagement?.retweets != null) parts.push(`🔁 ${engagement.retweets.toLocaleString('ru-RU')}`);
    const comments = engagement?.replies ?? entry.commentsCount;
    if (comments != null) parts.push(`💬 ${comments.toLocaleString('ru-RU')}`);
    if (engagement?.views != null) parts.push(`👁 ${engagement.views.toLocaleString('ru-RU')}`);
    return parts.join(' · ');
  };

  return (
    <section data-testid="summary-center" class="mt-3 border-t border-gray-200 pt-3">
      <h2 class="mb-2 text-sm font-semibold text-gray-900">Резюме</h2>
      <div class="space-y-2">
        <For each={props.entries}>
          {(entry) => (
            <article
              data-testid="summary-center-entry"
              data-external-id={entry.externalId}
              data-phase={entry.phase}
              class="rounded-md border border-gray-200 bg-white px-3 py-2.5 shadow-sm"
            >
              <div class="text-[11px] font-medium tracking-wide text-gray-600">{entry.sourceLabel}</div>
              <h3 class="mt-0.5 break-words text-sm font-medium text-gray-900">{entry.title}</h3>
              <Show when={stats(entry)}>{(text) => <div class="mt-0.5 text-[11px] tabular-nums text-gray-600">{text()}</div>}</Show>
              {/* Заголовок у гостевого API — только первая строка твита: полный
                  текст складываем в details, чтобы блок не разрастался. */}
              <Show when={entry.body && stripHtml(entry.body) !== entry.title}>
                <details class="mt-2 border-t border-gray-200 pt-1.5" data-testid="summary-center-body">
                  <summary class="cursor-pointer rounded text-[11px] font-medium text-gray-700 hover:text-gray-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-900">
                    текст твита
                  </summary>
                  <p class="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-words text-sm leading-5 text-gray-700">{stripHtml(entry.body!)}</p>
                </details>
              </Show>
              <Show when={entry.phase === 'ready'}>
                {/* Подпись нужна, когда раскрыт текст твита: иначе граница
                    пересказа держится только на цветной линейке. */}
                <div class="mt-2 text-[11px] font-medium tracking-wide text-gray-700">Пересказ</div>
                <p
                  data-testid="summary-center-summary"
                  class="mt-0.5 max-h-72 overflow-auto whitespace-pre-wrap break-words border-l-2 border-green-400 pl-2 text-sm leading-5 text-gray-800"
                >
                  {entry.summary}
                </p>
              </Show>
              <Show when={entry.phase === 'waiting'}>
                <p class="mt-2 text-sm text-gray-500">готовим резюме…</p>
              </Show>
              <Show when={entry.phase === 'error'}>
                <p class="mt-2 text-sm text-red-700">не удалось: {entry.error}</p>
                <button
                  type="button"
                  class="mt-1.5 rounded border border-gray-300 bg-white px-1.5 py-0.5 text-[11px] text-gray-700 hover:border-gray-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-900"
                  onClick={() => props.onRetry(entry)}
                >
                  повторить
                </button>
              </Show>
              <a
                class="mt-2 block w-fit rounded border border-gray-300 px-1.5 py-0.5 text-[11px] font-medium text-gray-700 underline decoration-gray-300 underline-offset-2 hover:border-gray-500 hover:text-gray-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-900"
                href={entry.url}
                target="_blank"
                rel="noreferrer"
              >
                Источник
              </a>
            </article>
          )}
        </For>
      </div>
      {/* Кнопка живёт под списком: раздел рендерится только при непустом списке. */}
      <div class="mt-2 flex">
        <button
          type="button"
          data-testid="summary-center-clear"
          class="w-full rounded border border-gray-300 bg-white px-2 py-1 text-[11px] font-medium text-gray-700 hover:border-gray-500 hover:bg-gray-50 hover:text-gray-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-900 sm:w-auto"
          onClick={() => props.onClear()}
        >
          Очистить
        </button>
      </div>
    </section>
  );
}

function RedditGroupView(props: {
  group: RedditGroup;
  defaultMode: RedditMode;
  onRequestSummary: (subject: SummarySubject) => void;
  phaseOf: (subject: { sourceType: SummarySourceType; externalId: string }) => SummaryPhase | null;
  onMarkRead: (group: RedditGroup, mode: RedditMode) => void;
  onMove: (group: RedditGroup, direction: 'up' | 'down') => void;
}) {
  const [activeMode, setActiveMode] = createSignal(props.defaultMode);
  const [isCollapsed, setIsCollapsed] = createSignal(false);

  // Клик по посту не раскрывает карточку: он просит резюме и подсвечивает её,
  // поэтому высота строки и лента не меняются.
  const requestSummary = (item: FeedItem) => {
    props.onRequestSummary({
      sourceType: 'reddit',
      externalId: item.externalId,
      sourceLabel: `Reddit · r/${props.group.subreddit}`,
      title: item.title,
      body: null,
      score: item.score,
      commentsCount: item.commentsCount,
      url: item.url,
    });
  };

  const cycleMode = () => {
    setActiveMode((current) => {
      const idx = MODES.indexOf(current);
      return MODES[(idx + 1) % MODES.length];
    });
  };

  const items = () => props.group.itemsByMode[activeMode()] ?? [];
  const latestItem = () => items()[0] ?? null;

  return (
    <section class="border-b border-gray-100 py-3 last:border-b-0">
      <div class="mb-2 flex items-start justify-between gap-3">
        <button class="min-w-0 flex-1 text-left" onClick={() => setIsCollapsed((collapsed) => !collapsed)} aria-expanded={!isCollapsed()}>
          <span class="block text-sm font-semibold text-gray-900">r/{props.group.subreddit}</span>
          <Show when={isCollapsed()}>
            <Show when={latestItem()} fallback={<span class="mt-0.5 block truncate text-xs text-gray-400">нет данных для этого режима</span>}>
              {(item) => <span class="mt-0.5 block truncate text-xs text-gray-500">последний: {item().title}</span>}
            </Show>
          </Show>
        </button>
        <div class="flex shrink-0 items-center gap-2">
          <button
            class={`rounded border border-gray-300 bg-white px-2 py-0.5 text-[11px] font-medium ${activeMode() === 'new' ? 'cursor-default text-gray-300' : 'text-gray-600 hover:border-green-400 hover:bg-green-50 hover:text-green-700'}`}
            onClick={() => props.onMarkRead(props.group, activeMode())}
            disabled={activeMode() === 'new'}
            title={
              activeMode() === 'new'
                ? 'режим «новые» не помечается: пост может позже подняться в топ'
                : 'пометить прочитанными посты, видимые в текущем режиме'
            }
          >
            ✓
          </button>
          <button
            class="rounded border border-gray-300 bg-white px-2 py-0.5 text-[11px] font-medium text-gray-600 hover:border-gray-500 hover:bg-gray-100 hover:text-gray-900"
            onClick={() => props.onMove(props.group, 'up')}
            title="поднять источник на позицию выше"
          >
            ↑
          </button>
          <button
            class="rounded border border-gray-300 bg-white px-2 py-0.5 text-[11px] font-medium text-gray-600 hover:border-gray-500 hover:bg-gray-100 hover:text-gray-900"
            onClick={() => props.onMove(props.group, 'down')}
            title="опустить источник на позицию ниже"
          >
            ↓
          </button>
          <button
            class="cursor-pointer border-b border-dotted border-gray-300 text-[11px] text-gray-500 hover:border-gray-600 hover:text-gray-800"
            onClick={cycleMode}
            title="кликните чтобы переключить режим"
          >
            {MODE_LABELS[activeMode()] ?? activeMode()}
          </button>
          <button
            class="rounded border border-gray-100 px-2 py-0.5 text-[11px] text-gray-500 hover:border-gray-200 hover:text-gray-800"
            onClick={() => setIsCollapsed((collapsed) => !collapsed)}
          >
            {isCollapsed() ? 'развернуть' : 'свернуть'}
          </button>
        </div>
      </div>
      <Show when={!isCollapsed()}>
        <div class="space-y-1">
          <For each={items()} fallback={<div class="text-xs text-gray-400">нет данных для этого режима</div>}>
            {(item) => {
              const isItemNew = () => !item.viewed;
              const tone = () => props.phaseOf({ sourceType: 'reddit', externalId: item.externalId });
              return (
                <article class={`rounded border border-transparent ${cardTone(tone(), isItemNew())} hover:border-gray-100`}>
                  <button class="grid w-full grid-cols-[1fr_auto] gap-3 px-2 py-1.5 text-left" onClick={() => requestSummary(item)} title="резюме появится в центре">
                    <span class="truncate text-sm text-gray-900">{item.title}</span>
                    <span class="whitespace-nowrap text-xs text-gray-500">▲ {item.score ?? 0} · 💬 {item.commentsCount ?? 0}</span>
                  </button>
                </article>
              );
            }}
          </For>
        </div>
        <Show when={latestItem()}>
          {(item) => <div class="mt-1 text-[11px] text-gray-300">новейший пост: {formatPublished(item().publishedAt)}</div>}
        </Show>
      </Show>
      <Updated at={props.group.lastUpdatedAt} error={props.group.lastError} />
    </section>
  );
}

function ModelsSection(props: { title: string; section: Section<ModelItem>; showContext?: boolean }) {
  return (
    <section class="border-b border-gray-100 py-3 last:border-b-0">
      <div class="mb-2 flex items-center justify-between gap-3">
        <h2 class="text-sm font-semibold text-gray-900">{props.title}</h2>
      </div>
      <div class="space-y-1.5">
        <For each={props.section.items} fallback={<div class="text-xs text-gray-400">нет данных</div>}>
          {(model) => (
            <a class="block rounded px-2 py-1.5 hover:bg-gray-50" href={model.url} target="_blank" rel="noreferrer">
              <div class="truncate text-sm text-gray-900">{model.name}</div>
              <div class="mt-0.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-gray-500">
                <Show when={props.showContext}>
                  <span>{formatCost(model.inputCostPerMillion)} / 1M input</span>
                  <span>ctx {formatContext(model.contextLength)}</span>
                </Show>
                <Show when={!props.showContext && model.description}>
                  <span class="line-clamp-1">{model.description}</span>
                </Show>
              </div>
            </a>
          )}
        </For>
      </div>
      <Updated at={props.section.lastUpdatedAt} error={props.section.lastError} />
    </section>
  );
}

/** Зачёркнутое значение до промо — семантический <del> рядом с текущим. */
function Struck(props: { value: string | null }) {
  return (
    <Show when={props.value}>
      {(value) => (
        <del class="mr-1 text-gray-400" title="значение до промо">
          {value()}
        </del>
      )}
    </Show>
  );
}

/** «Off-Peak» → «off», «≤ 272K tokens» → «≤272K»: короткая метка в строке, полная — в title. */
const shortVariantLabel = (label: string | null): string | null => {
  if (!label) return null;
  if (label === 'Off-Peak') return 'off';
  if (label === 'Peak') return 'peak';
  return label.replace(/\s*tokens$/i, '').replace(/([≤<>])\s+/g, '$1') || null;
};

/** Первая часть промо-подписи (множитель); полный текст с датой остаётся в title. */
const firstClause = (text: string | null): string | null => text?.split('·')[0]?.trim() || null;

/** Окно подсветки свежего события — 24 часа, как у изменений OpenCode Go. */
const RECENT_EVENT_HIGHLIGHT_MS = 24 * 60 * 60_000;

/** Подсветка свежего события (изменение данных OpenCode Go, переход фри-модели
 *  в ноль): включается по отметке времени и сама гаснет через окно. Следит за
 *  сменой значения: компоненты переживают рефетчи (reconcile), поэтому одного
 *  init-сигнала недостаточно. */
function useRecentSignal(at: () => string | null, windowMs: number = RECENT_EVENT_HIGHLIGHT_MS): () => boolean {
  const [isRecent, setIsRecent] = createSignal(false);
  createEffect(() => {
    const raw = at();
    const parsed = raw ? Date.parse(raw) : Number.NaN;
    const remainingMs = Number.isNaN(parsed) ? 0 : parsed + windowMs - Date.now();
    setIsRecent(remainingMs > 0);
    if (remainingMs > 0) {
      const timer = setTimeout(() => setIsRecent(false), remainingMs);
      onCleanup(() => clearTimeout(timer));
    }
  });
  return isRecent;
}

/** Многострочный тултип карточки модели: что именно изменилось (дифф пишет
 *  репозиторий при рефреше) либо факт исчезновения из каталога. */
function modelTooltip(externalId: string, model: {
  missing: boolean;
  lastSeenAt: string | null;
  changed: boolean;
  dataChangedAt: string | null;
  dataChangeNote: string | null;
}): string {
  if (model.missing) {
    const seen = model.lastSeenAt ? new Date(model.lastSeenAt).toLocaleString('ru-RU') : 'неизвестно';
    return `${externalId}\nисчезла из каталога источника\nпоследний раз видима: ${seen}`;
  }
  if (model.changed && model.dataChangedAt) {
    const when = new Date(model.dataChangedAt).toLocaleString('ru-RU');
    const header = `данные изменились ${when}`;
    return model.dataChangeNote ? `${externalId}\n${header}:\n${model.dataChangeNote}` : `${externalId}\n${header}`;
  }
  return externalId;
}

function OpencodeGoSection(props: { section: OpencodeGoSectionData | undefined }) {
  const allModels = () => props.section?.items ?? [];
  const visibleModels = () => allModels().filter((model) => model.visible);

  return (
    <section class="border-b border-gray-100 py-3 last:border-b-0">
      <h2 class="mb-2 text-sm font-semibold text-gray-900">OpenCode Go — модели</h2>
      <div class="space-y-1.5">
        <For
          each={visibleModels()}
          fallback={
            <div class="text-xs text-gray-400">
              {allModels().length > 0 ? 'все модели скрыты — включите их в «Настройках»' : 'нет данных'}
            </div>
          }
        >
          {(model) => {
            const isChanged = useRecentSignal(() => model.dataChangedAt);

            return (
              <a
                class={`block rounded px-2 py-1.5 ${model.missing ? 'line-through text-red-700 decoration-red-300 bg-red-50 hover:bg-red-100' : isChanged() ? 'bg-red-50 hover:bg-red-100' : 'hover:bg-gray-50'}`}
                href={model.url}
                target="_blank"
                rel="noreferrer"
                title={modelTooltip(model.externalId, {
                  missing: model.missing,
                  lastSeenAt: model.lastSeenAt,
                  changed: isChanged(),
                  dataChangedAt: model.dataChangedAt,
                  dataChangeNote: model.dataChangeNote,
                })}
              >
                <div class="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2">
                  <span class="truncate text-sm text-gray-900">{model.name}</span>
                  <span class="whitespace-nowrap text-right text-[11px] tabular-nums text-gray-500" title="Лимит расходов в месяц (USD)">
                    💵 <Struck value={formatUsd(model.monthlyLimitOriginalUsd)} />
                    <span>{formatUsd(model.monthlyLimitUsd) ?? '—'}/мес</span>
                    <Show when={firstClause(model.monthlyLimitNote)}>
                      {(note) => <span class="text-gray-400" title={model.monthlyLimitNote ?? undefined}> ({note()})</span>}
                    </Show>
                  </span>
                </div>
                <div class="mt-0.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-gray-500">
                  <span class="whitespace-nowrap" title="Цена за 1M выходных токенов (USD)">
                    <For each={model.outputPrices} fallback={<span>⚡ —</span>}>
                      {(price, index) => {
                        const hint = [shortVariantLabel(price.label), firstClause(price.note)].filter(Boolean).join(' ') || null;
                        const fullHint = [price.label, price.note].filter(Boolean).join(' · ') || null;

                        return (
                          <span>
                            <Show when={index() > 0}>{' · '}</Show>
                            <Show when={index() === 0}>{'⚡ '}</Show>
                            <Struck value={formatUsd(price.original)} />
                            <span>{formatUsd(price.value) ?? '—'}</span>
                            <Show when={hint}>{(text) => <span class="text-gray-400" title={fullHint ?? undefined}> ({text()})</span>}</Show>
                            <Show when={index() === model.outputPrices.length - 1}>{' /1M'}</Show>
                          </span>
                        );
                      }}
                    </For>
                  </span>
                  <span class="whitespace-nowrap" title="Оценка запросов за 5 часов (не гарантия)">
                    🔁 <Struck value={formatCount(model.requestsPer5hOriginal)} />
                    <span>{model.requestsPer5h != null ? `~${formatCount(model.requestsPer5h)}/5ч` : '—'}</span>
                  </span>
                  <span class="whitespace-nowrap" title="Средняя стоимость сессии по данным OpenCode (/data); есть не для всех моделей">
                    🧾 <span>{model.costPerSession != null ? `~${formatUsd(model.costPerSession)}/с` : '—'}</span>
                  </span>
                </div>
              </a>
            );
          }}
        </For>
      </div>
      <Updated at={props.section?.lastUpdatedAt ?? null} error={props.section?.lastError} hint="обновляется каждые 2 ч" />
    </section>
  );
}

/** Карточка фри-модели: категория, цена входа, контекст, бейджи «новая» и
 *  «стала бесплатной». Подсветка 24 часа — только по подтверждённому
 *  переходу платной модели в ноль, не по каждому скану. */
function FreeModelRow(props: { model: FreeModelItem }) {
  const model = props.model;
  const becameFreeRecently = useRecentSignal(() => model.freeSince);
  // Функция, а не константа: reconcile сохраняет компонент по id, и модель,
  // подешевевшая с almost-free до нуля, должна переключить подпись сразу.
  const categoryLabel = () => FREE_MODEL_CATEGORY_LABELS[model.category];
  const freeSinceLabel = () => (model.freeSince
    ? `стала бесплатной ${new Date(model.freeSince).toLocaleDateString('ru-RU')}`
    : null);
  const tooltip = () => [
    model.externalId,
    categoryLabel(),
    freeSinceLabel(),
    model.missing ? 'исчезла из каталога источника' : null,
  ].filter(Boolean).join('\n');

  return (
    <a
      data-testid="free-model"
      data-external-id={model.externalId}
      data-category={model.category}
      class={`block rounded px-2 py-1.5 ${model.missing ? 'line-through text-red-700 decoration-red-300 bg-red-50 hover:bg-red-100' : becameFreeRecently() ? 'bg-red-50 hover:bg-red-100' : 'hover:bg-gray-50'}`}
      href={model.url}
      target="_blank"
      rel="noreferrer"
      title={tooltip()}
    >
      <div class="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2">
        <span class="truncate text-sm text-gray-900">{model.name}</span>
        <span class="whitespace-nowrap text-[11px] tabular-nums text-gray-500" title="Цена входа за 1M токенов (USD)">
          {categoryLabel()} · {formatFreeModelInputCost(model.inputCostPerMillion)}/1M
        </span>
      </div>
      <div class="mt-0.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-gray-500">
        <span>ctx {formatContext(model.contextLength)}</span>
        <Show when={modelParameters(model.externalId)}>
          {(size) => <span title="Размерность указана в идентификаторе модели">параметры {size().total}{size().active ? ` · активных ${size().active}` : ''}</span>}
        </Show>
        <Show when={isNewFreeModel(model.firstSeenAt)}>
          <span class="rounded bg-amber-100 px-1 text-[10px] text-amber-800" title="появилась в каталоге меньше недели назад">новая</span>
        </Show>
        <Show when={freeSinceLabel()}>
          <span title="сканер увидел переход «была платной → стала бесплатной»">{freeSinceLabel()}</span>
        </Show>
        <Show when={model.missing}>
          <span class="text-red-700">нет в каталоге</span>
        </Show>
      </div>
    </a>
  );
}

/** Подборка «OpenRouter — фри и почти фри»: постоянные free-варианты, промо
 *  с нулевой ценой и модели дешевле порога `ALMOST_FREE_MAX_INPUT_USD_PER_MILLION`
 *  за 1M входных токенов. Выключенные в настройках сюда не попадают. */
function FreeModelsSection(props: { section: FreeModelsSectionData | undefined }) {
  const allModels = () => props.section?.items ?? [];
  const visibleModels = () => allModels().filter((model) => model.enabled);

  return (
    <section data-testid="free-models" class="border-b border-gray-100 py-3 last:border-b-0">
      <div class="mb-2 flex items-baseline justify-between gap-2">
        <h2 class="text-sm font-semibold text-gray-900">OpenRouter — фри и почти фри</h2>
        <Show when={visibleModels().length > 0}>
          <span class="text-[11px] text-gray-400">{visibleModels().length} в списке</span>
        </Show>
      </div>
      {/* Список ограничен по высоте и прокручивается внутри. Фри-моделей
          десятки, и без этого они вытесняли бы «новые модели», OpenCode Go и
          блоки резюме, особенно в мобильной одной колонке. Прячем высоту, а
          не модели: лимит сбора/архива не меняется, все строки в DOM. */}
      <div data-testid="free-models-list" class="max-h-72 space-y-1 overflow-y-auto pr-1">
        <For
          each={visibleModels()}
          fallback={
            <div class="text-xs text-gray-400">
              {allModels().length > 0 ? 'все фри-модели выключены — включите их в «Настройках»' : 'нет данных'}
            </div>
          }
        >
          {(model) => <FreeModelRow model={model} />}
        </For>
      </div>
      <Updated at={props.section?.lastUpdatedAt ?? null} error={props.section?.lastError} hint="каталог обновляется раз в 6 ч" />
    </section>
  );
}

function XSection(props: {
  section: Section<FeedItem>;
  onRequestSummary: (subject: SummarySubject) => void;
  phaseOf: (subject: { sourceType: SummarySourceType; externalId: string }) => SummaryPhase | null;
}) {
  const [isCollapsed, setIsCollapsed] = createSignal(false);
  const label = () => (props.section.sourceKey ?? 'X.com').replace(/^x-/, '');
  const latestItem = () => props.section.items[0] ?? null;

  const isNew = (item: FeedItem) => !item.viewed;

  // Твит тоже не раскрывается: английский текст уже на карточке, а резюме уходит в центр.
  const requestSummary = (item: FeedItem) => {
    const tweetId = extractTweetId(item.url);
    props.onRequestSummary({
      sourceType: 'x_rss',
      externalId: item.externalId,
      sourceLabel: `X · ${label()}`,
      title: item.title,
      body: item.body,
      score: item.score,
      commentsCount: item.commentsCount,
      url: tweetId ? `https://x.com/i/status/${tweetId}` : item.url,
    });
  };

  return (
    <section class="border-b border-gray-100 py-3 last:border-b-0">
      <div class="mb-2 flex items-start justify-between gap-3">
        <button class="min-w-0 flex-1 text-left" onClick={() => setIsCollapsed((collapsed) => !collapsed)} aria-expanded={!isCollapsed()}>
          <span class="block text-sm font-semibold text-gray-900">{label()}</span>
          <Show when={isCollapsed()}>
            <Show when={latestItem()} fallback={<span class="mt-0.5 block truncate text-xs text-gray-400">нет данных</span>}>
              {(item) => <span class="mt-0.5 block truncate text-xs text-gray-500">последний: {item().title}</span>}
            </Show>
          </Show>
        </button>
        <button
          class="shrink-0 rounded border border-gray-100 px-2 py-0.5 text-[11px] text-gray-500 hover:border-gray-200 hover:text-gray-800"
          onClick={() => setIsCollapsed((collapsed) => !collapsed)}
        >
          {isCollapsed() ? 'развернуть' : 'свернуть'}
        </button>
      </div>
      <Show when={!isCollapsed()}>
        <div class="space-y-1.5">
          <For each={props.section.items} fallback={<div class="text-xs text-gray-400">нет данных</div>}>
            {(item) => {
              const tone = () => props.phaseOf({ sourceType: 'x_rss', externalId: item.externalId });
              return (
                <article class={`rounded border border-transparent ${cardTone(tone(), isNew(item))} hover:border-gray-100`}>
                  <button
                    class="grid w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-3 px-2 py-1.5 text-left"
                    onClick={() => requestSummary(item)}
                    title="резюме появится в центре"
                  >
                    <span class="line-clamp-2 text-sm text-gray-900">{item.title}</span>
                    {/* Лайки из данных ленты — видны до клика, без запроса на
                        рендер. У строк без метрик score = null: unknown не
                        подменяем нулём и бейдж не рисуем. */}
                    <Show when={item.score !== null}>
                      <span class="whitespace-nowrap text-xs text-gray-500" title="лайки из данных ленты X">
                        ❤ {formatCount(item.score)}
                      </span>
                    </Show>
                  </button>
                </article>
              );
            }}
          </For>
        </div>
      </Show>
      <Updated at={props.section.lastUpdatedAt} error={props.section.lastError} />
    </section>
  );
}

function GithubTrendsSection(props: { section: Section<FeedItem>; onOpened: (item: FeedItem) => void }) {
  const [isCollapsed, setIsCollapsed] = createSignal(true);
  const [openIds, setOpenIds] = createSignal<Set<number>>(new Set());
  const latestItem = () => props.section.items[0] ?? null;

  const isItemNew = (item: FeedItem) => !item.viewed;

  const toggle = (item: FeedItem) => {
    const wasOpen = openIds().has(item.id);
    setOpenIds((current) => {
      const next = new Set(current);
      if (next.has(item.id)) next.delete(item.id);
      else next.add(item.id);
      return next;
    });
    if (!wasOpen) props.onOpened(item);
  };

  return (
    <section class="border-b border-gray-100 py-3 last:border-b-0">
      <div class="mb-2 flex items-start justify-between gap-3">
        <button class="min-w-0 flex-1 text-left" onClick={() => setIsCollapsed((collapsed) => !collapsed)} aria-expanded={!isCollapsed()}>
          <span class="block text-sm font-semibold text-gray-900">GitHub Trending</span>
          <Show when={isCollapsed()}>
            <Show when={latestItem()} fallback={<span class="mt-0.5 block truncate text-xs text-gray-400">нет данных</span>}>
              {(item) => <span class="mt-0.5 block truncate text-xs text-gray-500">{item().title}</span>}
            </Show>
          </Show>
        </button>
        <button
          class="shrink-0 rounded border border-gray-100 px-2 py-0.5 text-[11px] text-gray-500 hover:border-gray-200 hover:text-gray-800"
          onClick={() => setIsCollapsed((collapsed) => !collapsed)}
        >
          {isCollapsed() ? 'развернуть' : 'свернуть'}
        </button>
      </div>
      <Show when={!isCollapsed()}>
        <div class="space-y-1">
          <For each={props.section.items} fallback={<div class="text-xs text-gray-400">нет данных</div>}>
            {(item) => (
              <article class={`rounded border border-transparent ${isItemNew(item) ? 'bg-amber-50' : 'hover:bg-gray-50'} hover:border-gray-100`}>
                <button class="grid w-full grid-cols-[1fr_auto] gap-3 px-2 py-1.5 text-left" onClick={() => toggle(item)}>
                  <span class="truncate text-sm text-gray-900">{item.title}</span>
                  <span class="whitespace-nowrap text-xs text-gray-500">★ {item.score ?? 0}{item.commentsCount ? ` (+${item.commentsCount})` : ''}</span>
                </button>
                <Show when={openIds().has(item.id)}>
                  <div class="px-2 pb-2 text-xs leading-5 text-gray-600">
                    <Show when={item.body} fallback={<p class="text-gray-400">Описания нет.</p>}>
                      <p class="whitespace-pre-wrap">{item.body}</p>
                    </Show>
                    <a class="mt-1 inline-block text-gray-900 underline decoration-gray-300 underline-offset-2" href={item.url} target="_blank" rel="noreferrer">
                      Открыть на GitHub
                    </a>
                  </div>
                </Show>
              </article>
            )}
          </For>
        </div>
      </Show>
      <Updated at={props.section.lastUpdatedAt} error={props.section.lastError} />
    </section>
  );
}



export default function App() {
  const [dashboard, { refetch }] = createResource(fetchDashboard);
  const [page, setPage] = createSignal<'news' | 'settings'>('news');
  const [redditModes, setRedditModes] = createStore<Partial<Record<string, RedditMode>>>({});
  const preferredRedditMode = (sourceKey: string): RedditMode => redditModes[sourceKey] ?? readRedditMode(sourceKey);
  const setPreferredRedditMode = (sourceKey: string, mode: RedditMode): void => {
    setRedditModes(sourceKey, mode);
    writeRedditMode(sourceKey, mode);
  };

  // Дашборд переподтягивается каждые 5 минут и после действий. reconcile
  // сохраняет ссылки на неизменившиеся строки, поэтому <For> не пересоздаёт
  // компоненты: открытые посты, выбранные режимы и резюме переживают
  // обновление данных; исчезнувшие с экрана строки удаляются как обычно.
  const [view, setView] = createStore<{ data: Dashboard | null }>({ data: null });
  createEffect(() => {
    if (dashboard.state !== 'ready') return;
    const fresh = dashboard();
    if (fresh) setView('data', reconcile(withRowIds(fresh), { key: 'id' }));
  });

  // Сервер обновляет источник раз в 2 часа; открытая страница переподтягивает
  // дашборд раз в 5 минут, чтобы данные не протухали до перезагрузки.
  const autoRefreshTimer = setInterval(() => refetch(), 5 * 60_000);
  onCleanup(() => clearInterval(autoRefreshTimer));

  // Резюме в центре — только память страницы: после Ctrl-R ни подсветки, ни
  // блоков нет, а прочитанность приходит с сервера как обычно.
  const [summaryCenter, setSummaryCenter] = createStore<{ entries: SummaryCenterEntry[] }>({ entries: [] });
  // Подсветка карточек — отдельный сигнал: очистка центра меняет только список
  // блоков, а waiting/error/ready обеих колонок остаются как были.
  const [summaryPhases, setSummaryPhases] = createSignal<SummaryPhases>({});
  const summaryRuns = createSummaryRuns();
  const summaryTransport: SummaryTransport = { get: fetchItemSummary, request: requestItemSummary };

  const summaryPhase = (subject: { sourceType: SummarySourceType; externalId: string }): SummaryPhase | null =>
    phaseOf(summaryPhases(), subject);

  // reconcile по ключу материала: смена статуса и приход счётчиков обновляют
  // поля на месте, поэтому <For> не пересоздаёт блок — открытый текст твита и
  // прокрутка пользователя переживают обновление.
  const setEntries = (entries: SummaryCenterEntry[]): void => {
    setSummaryCenter('entries', reconcile(entries, { key: 'id' }));
  };

  // Клик по карточке: блок в центр, подсветка на карточке; прочитанной она
  // становится только когда резюме готово — при ошибке ничего не помечается.
  const requestSummary = async (subject: SummarySubject): Promise<void> => {
    const entries = beginEntry(summaryCenter.entries, subject);
    if (entries === summaryCenter.entries) return;

    setEntries(entries);
    setSummaryPhases((phases) => withPhase(phases, subject, 'waiting'));
    const run = summaryRuns.start(summaryKey(subject));
    if (subject.sourceType === 'x_rss') void loadEngagement(subject, run);
    const outcome = await waitForSummary(subject, summaryTransport);
    if (!summaryRuns.isCurrent(run)) return;

    // Очистка могла случиться, пока ждали: блок не возвращаем и прочитанной
    // карточку не помечаем — показанного после очистки текста нет. Подсветку
    // доводим до конца, иначе ожидание осталось бы навсегда.
    setSummaryPhases((phases) => withPhase(phases, subject, outcome.status));
    if (!summaryRuns.isBlockCurrent(run)) return;

    setEntries(settleEntry(summaryCenter.entries, run.key, outcome));
    if (outcome.status === 'ready') markOpened(subject);
  };

  /** Очистка меняет только список блоков: подсветка карточек, фильтры,
   *  сортировки и свёрнутость колонок остаются как были. */
  const clearSummaryCenter = () => {
    summaryRuns.clearCenter();
    setSummaryCenter('entries', []);
  };

  /** Счётчики твита — отдельный запрос, поэтому приходят после резюме. */
  const loadEngagement = async (subject: SummarySubject, run: SummaryRun) => {
    const tweetId = extractTweetId(subject.url);
    if (!tweetId) return;
    const engagement = await fetchTweetEngagement(tweetId);
    if (!engagement || !summaryRuns.isBlockCurrent(run)) return;
    setEntries(settleEngagement(summaryCenter.entries, run.key, engagement));
  };

  const toggleGoModel = async (externalId: string, visible: boolean) => {
    await patchGoModelVisibility(externalId, visible);
    await refetch();
  };

  // Локально помечаем и отправляем на сервер одни и те же строки за один обход.
  const markViewed = (matches: (item: FeedItem) => boolean): void => {
    const ids: number[] = [];
    setView('data', produce((draft) => {
      if (!draft) return;
      const mark = (items: FeedItem[]): void => {
        for (const item of items) {
          if (!matches(item)) continue;
          item.viewed = true;
          ids.push(item.id);
        }
      };
      for (const group of draft.reddit) for (const mode of MODES) mark(group.itemsByMode[mode] ?? []);
      for (const section of draft.x) mark(section.items);
      mark(draft.github.items);
    }));
    if (ids.length === 0) return;

    void fetch('/api/dashboard/viewed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    }).catch((error: unknown) => {
      console.warn('[web] failed to persist viewed ids', error);
    });
  };

  const markOpened = (item: { externalId: string }): void => {
    markViewed((row) => row.externalId === item.externalId);
  };

  // ✓ в шапке группы: помечаем прочитанными посты, видимые в текущем режиме
  // (день/неделя); режим «новые» кнопкой не помечается — пост может позже
  // подняться в топ и должен остаться подсвеченным. Тот же пост в соседнем
  // топ-режиме тоже считаем прочитанным, чтобы он не желтел при переключении.
  const markVisibleRead = (group: RedditGroup, mode: RedditMode): void => {
    const visible = new Set((group.itemsByMode[mode] ?? []).map((item) => item.externalId));
    const top = [...(group.itemsByMode.top_day ?? []), ...(group.itemsByMode.top_week ?? [])];
    const ids = new Set(top.filter((row) => !row.viewed && visible.has(row.externalId)).map((row) => row.id));
    markViewed((row) => ids.has(row.id));
  };

  // ↑/↓ в шапке Reddit-источника: поменяться местами с соседним источником.
  const moveReddit = async (group: RedditGroup, direction: 'up' | 'down') => {
    try {
      const response = await fetch(`/api/sources/${encodeURIComponent(group.sourceKey)}/move-${direction}`, { method: 'POST' });
      if (response.ok) refetch();
      else console.warn('[web] move source failed', group.sourceKey, response.status);
    } catch (error) {
      console.warn('[web] move source failed', group.sourceKey, error);
    }
  };

  return (
    <main class="mx-auto max-w-[1500px] px-4 py-5 text-gray-950">
      <header class="mb-4 border-b border-gray-100 pb-3">
        <div class="flex items-center justify-between gap-4">
          <h1 class="text-lg font-semibold tracking-tight">Agent news</h1>
          <div class="flex items-center gap-3">
            <Show when={page() === 'news'}>
              <button class="text-xs text-gray-400 hover:text-gray-800" onClick={() => refetch()}>
                обновить страницу
              </button>
            </Show>
          </div>
        </div>
        <nav class="mt-3 flex gap-1">
          <button
            class={`rounded-t px-3 py-1.5 text-xs ${page() === 'news' ? 'bg-white font-semibold text-gray-900 border-x border-t border-gray-100' : 'text-gray-400 hover:text-gray-800'}`}
            onClick={() => setPage('news')}
          >
            Новости
          </button>
          <button
            class={`rounded-t px-3 py-1.5 text-xs ${page() === 'settings' ? 'bg-white font-semibold text-gray-900 border-x border-t border-gray-100' : 'text-gray-400 hover:text-gray-800'}`}
            onClick={() => setPage('settings')}
          >
            Настройки
          </button>
        </nav>
      </header>

      <Show when={page() === 'settings'}>
        <SettingsView
          goSection={() => view.data?.opencodeGo}
          onToggleGoModel={toggleGoModel}
          redditMode={preferredRedditMode}
          onRedditModeChange={setPreferredRedditMode}
        />
      </Show>

      <Show when={page() === 'news'}>
      <Show when={dashboard.loading}>
        <div class="text-sm text-gray-400">загрузка…</div>
      </Show>
      <Show when={dashboard.state === 'errored'}>
        <div role="alert" class="text-sm text-red-600">
          Не удалось загрузить дашборд.{' '}
          <button type="button" class="underline" onClick={() => void refetch()}>Повторить</button>
        </div>
      </Show>

      <Show when={view.data}>
        {(data) => (
          <>
            <Show when={data().alerts.length > 0}>
              <div class="mb-3 rounded border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-900">
                ⚠ Не обновляются:{' '}
                <For each={data().alerts}>
                  {(a, i) => (
                    <span>
                      {i() > 0 ? ', ' : ''}
                      {a.label} ({formatAlertAge(a.ageMinutes)}): {a.detail}
                    </span>
                  )}
                </For>
              </div>
            </Show>
            <div class="grid grid-cols-1 gap-5 lg:grid-cols-3">
            <section class="rounded border border-gray-100 bg-white p-3">
              <div class="border-b border-gray-100 pb-2 text-sm font-semibold text-gray-900">Reddit</div>
              <For each={data().reddit}>
                {(group) => (
                  <RedditGroupView
                    group={group}
                    defaultMode={preferredRedditMode(group.sourceKey)}
                    onRequestSummary={(subject) => void requestSummary(subject)}
                    phaseOf={summaryPhase}
                    onMarkRead={markVisibleRead}
                    onMove={moveReddit}
                  />
                )}
              </For>
            </section>
            <section data-testid="center-column" class="min-w-0 rounded border border-gray-100 bg-white p-3">
              <FreeModelsSection section={data().openrouterFree} />
              <ModelsSection title="OpenRouter — новые модели" section={data().openrouter} showContext />
              <OpencodeGoSection section={data().opencodeGo} />
              <Show when={summaryCenter.entries.length > 0}>
                <SummaryCenter
                  entries={summaryCenter.entries}
                  onRetry={(entry) => void requestSummary(entry)}
                  onClear={clearSummaryCenter}
                />
              </Show>
            </section>
            <section class="rounded border border-gray-100 bg-white p-3">
              <Show when={data().github.items.length > 0}>
                <GithubTrendsSection section={data().github} onOpened={markOpened} />
              </Show>
              <For each={data().x}>
                {(xsec) => <XSection section={xsec} onRequestSummary={(subject) => void requestSummary(subject)} phaseOf={summaryPhase} />}
              </For>
            </section>
          </div>
          </>
        )}
      </Show>
      </Show>
    </main>
  );
}
