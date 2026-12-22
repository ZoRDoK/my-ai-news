import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultSummarySettings,
  getSummarySettings,
  parseSummarySettingsPayload,
  resolveConfiguredSummaryTarget,
  validateSummarySettings,
} from './settings';
import { resolveSummaryTarget, type SummaryCatalog } from './catalog';

// Каталог Pi читается с диска — в тесте цели важен только передаваемый выбор.
vi.mock('./catalog', () => ({ resolveSummaryTarget: vi.fn() }));

const dbState = vi.hoisted(() => ({
  row: null as { value: unknown } | null,
  writes: [] as { key: string; value: Record<string, unknown>; updatedAt: Date }[],
}));

vi.mock('../db/client', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => (dbState.row ? [dbState.row] : []) }),
      }),
    }),
    insert: () => ({
      values: (entry: { key: string; value: Record<string, unknown>; updatedAt: Date }) => ({
        onConflictDoUpdate: async () => {
          dbState.writes.push(entry);
          dbState.row = { value: entry.value };
        },
      }),
    }),
  },
}));

beforeEach(() => {
  dbState.row = null;
  dbState.writes.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const catalog: SummaryCatalog = {
  loadedAt: '2026-10-02T00:00:00.000Z',
  providers: [
    {
      id: 'opencode',
      name: 'OpenCode Zen',
      models: [
        {
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          baseUrl: 'https://opencode.ai/zen/v1',
          levels: [
            { id: 'low', effort: 'low' },
            { id: 'high', effort: 'high' },
            { id: 'max', effort: 'max' },
          ],
        },
      ],
    },
  ],
};

describe('summary defaults', () => {
  it('leaves provider and model unset when env is not configured', () => {
    expect(defaultSummarySettings({})).toEqual({
      provider: '',
      model: '',
      reasoningLevel: null,
    });
  });

  it('passes a non-default provider, model and level through', () => {
    expect(defaultSummarySettings({ provider: 'zai', model: 'glm-5.3', reasoningLevel: 'max' })).toEqual({
      provider: 'zai',
      model: 'glm-5.3',
      reasoningLevel: 'max',
    });
  });

  it('requires provider and model together; a missing level means no reasoning', () => {
    expect(defaultSummarySettings({ provider: 'zai' })).toEqual(defaultSummarySettings({}));
    expect(defaultSummarySettings({ model: 'glm-5.3' })).toEqual(defaultSummarySettings({}));
    expect(defaultSummarySettings({ provider: 'zai', model: 'glm-5.3' })).toEqual({
      provider: 'zai',
      model: 'glm-5.3',
      reasoningLevel: null,
    });
  });

  it('uses configured defaults when nothing is saved', async () => {
    await expect(getSummarySettings()).resolves.toEqual(defaultSummarySettings());
  });

  it('takes the default from SUMMARY_* env variables', async () => {
    vi.stubEnv('SUMMARY_PROVIDER', 'zai');
    vi.stubEnv('SUMMARY_MODEL', 'glm-5.3');
    vi.stubEnv('SUMMARY_REASONING_LEVEL', 'max');
    vi.resetModules();

    const fresh = await import('./settings');

    expect(fresh.defaultSummarySettings()).toEqual({
      provider: 'zai',
      model: 'glm-5.3',
      reasoningLevel: 'max',
    });
    await expect(fresh.getSummarySettings()).resolves.toEqual({
      provider: 'zai',
      model: 'glm-5.3',
      reasoningLevel: 'max',
    });
  });

  it('keeps saved settings ahead of configured defaults', async () => {
    dbState.row = { value: { provider: 'openrouter', model: 'meta/muse', reasoningLevel: 'low' } };

    await expect(getSummarySettings()).resolves.toEqual({
      provider: 'openrouter',
      model: 'meta/muse',
      reasoningLevel: 'low',
    });
    expect(dbState.writes).toHaveLength(0);
  });

  it('migrates saved settings away from the retired provider', async () => {
    dbState.row = { value: { provider: 'r4', model: 'deepseek-v4.1-flash', reasoningLevel: 'xhigh' } };

    await expect(getSummarySettings()).resolves.toEqual(defaultSummarySettings());
    expect(dbState.writes).toHaveLength(1);
    expect(dbState.writes[0].value).toEqual(defaultSummarySettings());
  });
});

describe('parseSummarySettingsPayload', () => {
  it('accepts provider/model with and without a level', () => {
    expect(parseSummarySettingsPayload({ provider: 'opencode', model: 'deepseek-v4.1-flash', reasoningLevel: 'high' }))
      .toEqual({ provider: 'opencode', model: 'deepseek-v4.1-flash', reasoningLevel: 'high' });
    expect(parseSummarySettingsPayload({ provider: 'ollama', model: 'gemma4' }))
      .toEqual({ provider: 'ollama', model: 'gemma4', reasoningLevel: null });
    expect(parseSummarySettingsPayload({ provider: 'opencode', model: 'm', reasoningLevel: '' }))
      .toEqual({ provider: 'opencode', model: 'm', reasoningLevel: null });
  });

  it('rejects malformed bodies', () => {
    expect(parseSummarySettingsPayload(null)).toBeNull();
    expect(parseSummarySettingsPayload({ model: 'm' })).toBeNull();
    expect(parseSummarySettingsPayload({ provider: 'opencode' })).toBeNull();
    expect(parseSummarySettingsPayload({ provider: '', model: 'm' })).toBeNull();
    expect(parseSummarySettingsPayload({ provider: 'opencode', model: 'm', reasoningLevel: 5 })).toBeNull();
  });
});

describe('resolveConfiguredSummaryTarget', () => {
  it('does not select a provider or model when nothing is configured', async () => {
    vi.mocked(resolveSummaryTarget).mockClear();
    vi.mocked(resolveSummaryTarget).mockReturnValue(null);

    await expect(resolveConfiguredSummaryTarget()).rejects.toThrow('summary target unavailable: /');
    expect(resolveSummaryTarget).toHaveBeenCalledExactlyOnceWith({ provider: '', model: '', reasoningLevel: null });
    expect(dbState.writes).toHaveLength(0);
  });

  it('отправляет в резолвер ровно сохранённый id и не подставляет другую модель', async () => {
    vi.mocked(resolveSummaryTarget).mockClear();
    dbState.row = { value: { provider: 'opencode-go', model: 'deepseek-flash', reasoningLevel: 'max' } };
    vi.mocked(resolveSummaryTarget).mockReturnValue(null);

    await expect(resolveConfiguredSummaryTarget()).rejects.toThrow('summary target unavailable: opencode-go/deepseek-flash');
    expect(resolveSummaryTarget).toHaveBeenCalledTimes(1);
    expect(resolveSummaryTarget).toHaveBeenCalledWith({ provider: 'opencode-go', model: 'deepseek-flash', reasoningLevel: 'max' });
    expect(dbState.writes).toHaveLength(0);
  });
});

describe('validateSummarySettings', () => {
  it('accepts a model from the catalog and checks the level', () => {
    expect(validateSummarySettings({ provider: 'opencode', model: 'deepseek-v4.1-flash', reasoningLevel: 'high' }, catalog)).toBe(true);
    expect(validateSummarySettings({ provider: 'opencode', model: 'deepseek-v4.1-flash', reasoningLevel: null }, catalog)).toBe(true);
    expect(validateSummarySettings({ provider: 'opencode', model: 'deepseek-v4.1-flash', reasoningLevel: 'xhigh' }, catalog)).toBe(false);
  });

  it('rejects retired providers and unknown models', () => {
    expect(validateSummarySettings({ provider: 'r4', model: 'deepseek-v4.1-flash', reasoningLevel: null }, catalog)).toBe(false);
    expect(validateSummarySettings({ provider: 'opencode', model: 'nope', reasoningLevel: null }, catalog)).toBe(false);
  });
});
