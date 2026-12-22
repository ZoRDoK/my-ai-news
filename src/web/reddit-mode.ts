export const REDDIT_MODES = ['new', 'top_day', 'top_week'] as const;
export type RedditMode = (typeof REDDIT_MODES)[number];

export const REDDIT_MODE_LABELS: Record<RedditMode, string> = {
  new: 'новые',
  top_day: 'топ за 24ч',
  top_week: 'топ за неделю',
};

const DEFAULT_REDDIT_MODE: RedditMode = 'top_day';
const STORAGE_PREFIX = 'ai-news:reddit-mode:';

export function readRedditMode(sourceKey: string): RedditMode {
  try {
    const saved = localStorage.getItem(STORAGE_PREFIX + sourceKey);
    return REDDIT_MODES.find((mode) => mode === saved) ?? DEFAULT_REDDIT_MODE;
  } catch {
    return DEFAULT_REDDIT_MODE;
  }
}

export function writeRedditMode(sourceKey: string, mode: RedditMode): void {
  try {
    localStorage.setItem(STORAGE_PREFIX + sourceKey, mode);
  } catch {
    // Если браузер запрещает запись, выбор остаётся в памяти страницы.
  }
}
