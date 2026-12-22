/** Клиент лимитов показа материалов (/api/settings/display-limits). */

export interface FeedDisplayLimits {
  default: number;
  overrides: Record<string, number>;
}

export const MIN_DISPLAY_LIMIT = 1;
export const MAX_DISPLAY_LIMIT = 50;

export function isDisplayLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_DISPLAY_LIMIT && value <= MAX_DISPLAY_LIMIT;
}

async function readLimits(response: Response): Promise<FeedDisplayLimits> {
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.error ?? `Лимиты показа: HTTP ${response.status}`);
  }

  const limits = (await response.json())?.limits;
  if (!isDisplayLimit(limits?.default) || !limits.overrides || typeof limits.overrides !== 'object'
    || Array.isArray(limits.overrides) || !Object.entries(limits.overrides).every(([key, value]) => key && isDisplayLimit(value))) {
    throw new Error('Сервер вернул некорректные лимиты показа');
  }
  return limits;
}

export async function fetchDisplayLimits(): Promise<FeedDisplayLimits> {
  const response = await fetch('/api/settings/display-limits');
  return readLimits(response);
}

export async function patchDisplayLimits(limits: FeedDisplayLimits): Promise<FeedDisplayLimits> {
  const response = await fetch('/api/settings/display-limits', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(limits),
  });
  return readLimits(response);
}
