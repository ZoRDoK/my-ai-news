import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCatalog, defaultReasoningLevel, type PiModelsFile, type PiStoreFile } from './catalog';

vi.mock('node:fs', () => ({
  readFileSync: vi.fn(() => { throw new Error('unexpected config file read'); }),
}));

afterEach(() => {
  expect(readFileSync).not.toHaveBeenCalled();
});

describe('buildCatalog', () => {
  const modelsFile: PiModelsFile = {
    providers: {
      zai: {
        models: [
          {
            id: 'glm-5.3-flashx',
            name: 'GLM-5.3-FlashX',
            api: 'openai-completions',
            baseUrl: 'https://api.z.ai/api/coding/paas/v4',
            thinkingLevelMap: { off: null, low: 'low', medium: null, high: 'high' },
          },
        ],
      },
      ollama: {
        baseUrl: 'http://localhost:11434/v1',
        api: 'openai-completions',
        models: [{ id: 'gemma4', reasoning: true }],
      },
      opencode: {
        models: [{ id: 'claude-fable-5-1', reasoning: true, api: 'anthropic-messages' }],
      },
      openrouter: {
        models: [{ id: 'meta/muse', thinkingLevelMap: { low: 'low' } }],
      },
    },
  };

  it('includes keyed OpenAI-compatible providers and skips the rest', () => {
    const catalog = buildCatalog(modelsFile, null, { zai: 'k', opencode: 'k', ollama: 'ollama', openrouter: undefined });
    expect(catalog.providers.map((provider) => provider.id)).toEqual(['zai', 'ollama']);
  });

  it('ignores providers outside the supported catalog', () => {
    const catalog = buildCatalog(
      { providers: { r4: { baseUrl: 'https://example.invalid', models: [{ id: 'model' }] } } },
      null,
      { r4: 'k' },
    );
    expect(catalog.providers).toEqual([]);
  });

  it('maps thinkingLevelMap to levels with their effort values', () => {
    const catalog = buildCatalog(modelsFile, null, { zai: 'k' });
    expect(catalog.providers[0].models[0].levels).toEqual([
      { id: 'low', effort: 'low' },
      { id: 'high', effort: 'high' },
    ]);
  });

  it('takes the model baseUrl first, then the provider one, then the Pi default', () => {
    const catalog = buildCatalog({ providers: { openrouter: { models: [{ id: 'meta/muse' }] } } }, null, { openrouter: 'k' });
    expect(catalog.providers[0].models[0].baseUrl).toBe('https://openrouter.ai/api/v1');
  });

  it('omits providers with no models left after filtering', () => {
    const catalog = buildCatalog({ providers: { opencode: { models: [{ id: 'claude', api: 'anthropic-messages' }] } } }, null, { opencode: 'k' });
    expect(catalog.providers).toEqual([]);
  });
});

describe('defaultReasoningLevel', () => {
  const model = (ids: string[]) => ({ id: 'm', name: 'M', baseUrl: 'u', levels: ids.map((id) => ({ id, effort: id })) });

  it('prefers xhigh, then high, then the first level', () => {
    expect(defaultReasoningLevel(model(['low', 'high', 'xhigh']))).toBe('xhigh');
    expect(defaultReasoningLevel(model(['low', 'high']))).toBe('high');
    expect(defaultReasoningLevel(model(['minimal']))).toBe('minimal');
    expect(defaultReasoningLevel(model([]))).toBeNull();
    expect(defaultReasoningLevel(undefined)).toBeNull();
  });
});

describe('levels from the Pi catalog store', () => {
  const store: PiStoreFile = {
    'opencode-go': {
      models: [
        { id: 'deepseek-v4-flash', reasoning: true, thinkingLevelMap: { minimal: null, low: 'low', medium: null, high: 'high', max: 'max' } },
        { id: 'glm-5.3', reasoning: true, thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
      ],
    },
  };
  const modelsFile: PiModelsFile = {
    providers: {
      'opencode-go': {
        models: [
          { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', reasoning: true },
          { id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: true },
          { id: 'no-reasoning', name: 'Plain model' },
        ],
      },
    },
  };

  it('uses the store map when models.json has none', () => {
    const catalog = buildCatalog(modelsFile, store, { 'opencode-go': 'k' });
    const model = catalog.providers[0].models.find((entry) => entry.id === 'deepseek-v4-flash');
    expect(model?.levels).toEqual([
      { id: 'low', effort: 'low' },
      { id: 'high', effort: 'high' },
      { id: 'max', effort: 'max' },
    ]);
  });

  it('falls back to the provider vocabulary for reasoning models without any map', () => {
    const catalog = buildCatalog(modelsFile, store, { 'opencode-go': 'k' });
    const model = catalog.providers[0].models.find((entry) => entry.id === 'deepseek-flash');
    expect(model?.levels.map((level) => level.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('gives no levels to non-reasoning models', () => {
    const catalog = buildCatalog(modelsFile, store, { 'opencode-go': 'k' });
    const model = catalog.providers[0].models.find((entry) => entry.id === 'no-reasoning');
    expect(model?.levels).toEqual([]);
  });
});
