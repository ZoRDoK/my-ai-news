import { describe, expect, it, vi } from 'vitest';
import { collectAlerts, effectiveViewed, mapFreeModelRows } from './dashboard';
import type { Model } from '../../db/schema';

// Чистые функции секции проверяются без БД: пул (и требование DATABASE_URL)
// не поднимается, рабочая БД не читается.
vi.mock('../../db/client', () => ({ db: {} }));

const NOW = new Date('2026-10-29T12:00:00.000Z');
const MISSING_SLACK_MS = 30 * 60_000;

const model = (patch: Partial<Model> & Pick<Model, 'id' | 'externalId'>): Model => ({
  provider: 'openrouter',
  sourceConfigId: 1,
  name: patch.externalId,
  url: `https://openrouter.ai/${patch.externalId}`,
  description: null,
  contextLength: 8_192,
  inputCostPerMillion: 0,
  sortOrder: patch.id,
  createdAtSource: new Date('2026-01-01T00:00:00.000Z'),
  firstSeenAt: new Date('2026-01-01T00:00:00.000Z'),
  lastSeenAt: new Date(NOW.getTime() - 60_000),
  updatedAt: new Date(NOW.getTime() - 60_000),
  ...patch,
});

const mapRows = (
  rows: Model[],
  options: { disabled?: string[]; freeSince?: Record<string, string>; lastSuccessAt?: Date | null; textInputs?: Record<string, boolean> } = {},
) => mapFreeModelRows({
  rows,
  scanState: { freeSince: options.freeSince ?? {}, textInputs: options.textInputs ?? Object.fromEntries(rows.map((row) => [row.externalId, true])) },
  visibility: { disabled: options.disabled ?? [] },
  lastSuccessAt: options.lastSuccessAt ?? null,
});

describe('mapFreeModelRows', () => {
  it('оставляет только фри/промо/почти фри и задаёт категорию по цене', () => {
    const items = mapRows([
      model({ id: 1, externalId: 'vendor/free:free', inputCostPerMillion: 0 }),
      model({ id: 2, externalId: 'vendor/promo', inputCostPerMillion: 0 }),
      model({ id: 3, externalId: 'vendor/cheap', inputCostPerMillion: 0.0004 }),
      model({ id: 4, externalId: 'vendor/regular', inputCostPerMillion: 3 }),
      model({ id: 5, externalId: 'vendor/edge', inputCostPerMillion: 0.001 }),
      model({ id: 6, externalId: 'vendor/unknown', inputCostPerMillion: null }),
    ]);

    expect(items.map((item) => [item.externalId, item.category])).toEqual([
      ['vendor/cheap', 'almost-free'],
      ['vendor/free:free', 'free'],
      ['vendor/promo', 'temporary-free'],
    ]);
  });

  it('исключает старые неизвестные и нетекстовые, но сохраняет будущие исчезновения', () => {
    const items = mapRows([
      model({ id: 1, externalId: 'old/gone' }),
      model({ id: 2, externalId: 'audio/model' }),
      model({ id: 3, externalId: 'text/gone', lastSeenAt: new Date(NOW.getTime() - MISSING_SLACK_MS - 1) }),
      model({ id: 4, externalId: 'text/current', lastSeenAt: NOW }),
    ], { textInputs: { 'audio/model': false, 'text/gone': true, 'text/current': true }, lastSuccessAt: NOW });

    expect(items.map((item) => [item.externalId, item.missing])).toEqual([
      ['text/current', false],
      ['text/gone', true],
    ]);
  });

  it('freeSince отдаётся только временно бесплатным', () => {
    const freeSince = {
      'vendor/promo': '2026-10-29T10:00:00.000Z',
      'vendor/free:free': '2026-10-29T10:00:00.000Z',
    };
    const items = mapRows([
      model({ id: 1, externalId: 'vendor/promo' }),
      model({ id: 2, externalId: 'vendor/free:free' }),
    ], { freeSince });

    const byId = new Map(items.map((item) => [item.externalId, item.freeSince]));
    expect(byId.get('vendor/promo')).toBe('2026-10-29T10:00:00.000Z');
    // Постоянный free-вариант не «подешевел»: подсветки перехода у него нет.
    expect(byId.get('vendor/free:free')).toBeNull();
  });

  it('enabled: выключенная в настройках модель остаётся в ответе с enabled=false', () => {
    const items = mapRows([
      model({ id: 1, externalId: 'vendor/on' }),
      model({ id: 2, externalId: 'vendor/off' }),
    ], { disabled: ['vendor/off'] });

    const byId = new Map(items.map((item) => [item.externalId, item.enabled]));
    expect(byId.get('vendor/on')).toBe(true);
    expect(byId.get('vendor/off')).toBe(false);
  });

  it('missing по отставанию lastSeenAt от последнего успешного рефреша', () => {
    const lastSuccessAt = NOW;
    const items = mapRows([
      model({ id: 1, externalId: 'vendor/fresh', lastSeenAt: NOW }),
      model({ id: 2, externalId: 'vendor/lagged', lastSeenAt: new Date(NOW.getTime() - MISSING_SLACK_MS - 1) }),
    ], { lastSuccessAt });

    const byId = new Map(items.map((item) => [item.externalId, item.missing]));
    expect(byId.get('vendor/fresh')).toBe(false);
    expect(byId.get('vendor/lagged')).toBe(true);
  });

  it('без успешного рефреша missing не выставляется (история не зачёркивается вслепую)', () => {
    const items = mapRows([
      model({ id: 1, externalId: 'vendor/old', lastSeenAt: new Date('2020-01-01T00:00:00.000Z') }),
    ], { lastSuccessAt: null });

    expect(items[0].missing).toBe(false);
  });

  it('порядок: новые модели первыми независимо от категории', () => {
    const items = mapRows([
      model({ id: 1, externalId: 'a/almost', inputCostPerMillion: 0.0009 }),
      model({ id: 2, externalId: 'b/free:free', createdAtSource: new Date('2026-02-01T00:00:00.000Z') }),
      model({ id: 3, externalId: 'c/promo-old', createdAtSource: new Date('2026-01-01T00:00:00.000Z') }),
      model({ id: 4, externalId: 'd/promo-new', createdAtSource: new Date('2026-03-01T00:00:00.000Z') }),
    ]);

    expect(items.map((item) => item.externalId)).toEqual([
      'd/promo-new',
      'b/free:free',
      'a/almost',
      'c/promo-old',
    ]);
  });
});

describe('collectAlerts', () => {
  const source = {
    id: 1,
    name: 'Reddit Node',
    subreddit: 'node',
    sourceKey: 'reddit-node',
    refreshIntervalMinutes: 30,
    createdAt: new Date('2026-10-01T00:00:00.000Z'),
  };

  it('reports stale Reddit sources even when deferrals did not record an error', () => {
    const lastSuccessAt = new Date(NOW.getTime() - 120 * 60_000);
    const stale = { ...source, lastSuccessAt, lastError: null };

    expect(collectAlerts([stale], NOW.getTime())).toEqual([
      { sourceKey: 'reddit-node', label: 'r/node', ageMinutes: 120, detail: 'нет свежих обновлений' },
    ]);
  });

  it('preserves the reason of a failed stale refresh', () => {
    const failed = { ...source, lastSuccessAt: null, lastError: 'GET https://example.test/new.rss failed: 404' };

    expect(collectAlerts([failed], NOW.getTime())).toMatchObject([
      { sourceKey: 'reddit-node', ageMinutes: null, detail: 'лента не найдена (404)' },
    ]);
  });

  it('keeps stale sources with no refresh row ahead of sources with a known age', () => {
    const untouched = { ...source, lastSuccessAt: null, lastError: null };
    const late = { ...source, sourceKey: 'late', lastSuccessAt: new Date(NOW.getTime() - 90 * 60_000), lastError: null };

    expect(collectAlerts([late, untouched], NOW.getTime())).toMatchObject([
      { sourceKey: source.sourceKey, ageMinutes: null },
      { sourceKey: 'late', ageMinutes: 90 },
    ]);
  });

  it('does not flag fresh data or a newly created source waiting for its first pass', () => {
    const fresh = { ...source, lastSuccessAt: NOW, lastError: 'timeout' };
    const newSource = { ...source, sourceKey: 'reddit-new', createdAt: NOW, lastSuccessAt: null, lastError: null };

    expect(collectAlerts([fresh, newSource], NOW.getTime())).toEqual([]);
  });
});

describe('effectiveViewed', () => {
  it.each([null, 'pending', 'error'] as const)('preserves the viewed flag for summary status %s', (status) => {
    expect(effectiveViewed(false, status)).toBe(false);
    expect(effectiveViewed(true, status)).toBe(true);
  });

  it('treats a new feed row with a ready summary as viewed', () => {
    expect(effectiveViewed(false, 'ready')).toBe(true);
  });
});
