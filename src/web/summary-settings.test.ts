import { describe, expect, it } from 'vitest';
import {
  pickReasoningLevel,
  readSummarySelection,
  type SummaryCatalogProvider,
  type SummarySettingsData,
} from './summary-settings';

/** Сохранённый id провайдер уже переименовал: в каталоге Pi осталась только
 *  новая модель с тем же отображаемым именем. */
const goModels: SummaryCatalogProvider = {
  id: 'opencode-go',
  name: 'OpenCode Go',
  models: [
    {
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      levels: [
        { id: 'low', effort: 'low' },
        { id: 'high', effort: 'high' },
        { id: 'max', effort: 'max' },
      ],
    },
    {
      id: 'kimi-k3',
      name: 'Kimi K3',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      levels: [{ id: 'high', effort: 'high' }],
    },
  ],
};

function data(settings: SummarySettingsData['settings'], providers = [goModels]): SummarySettingsData {
  return { settings, providers, loadedAt: '2026-10-29T00:00:00.000Z' };
}

describe('сохранённый выбор саммаризатора', () => {
  it('сохранённый старый id не подменяется новой моделью с тем же именем', () => {
    const selection = readSummarySelection(data({ provider: 'opencode-go', model: 'deepseek-flash', reasoningLevel: 'max' }));

    expect(selection.modelMissing).toBe(true);
    expect(selection.model).toBeUndefined();
    expect(selection.providerMissing).toBe(false);
    // UI обязан показать именно deepseek-flash, а не первый пункт каталога.
    expect(selection.settings.model).toBe('deepseek-flash');
    expect(goModels.models.map((model) => model.id)).not.toContain(selection.settings.model);
  });

  it('переименование модели при том же id оставляет выбор валидным', () => {
    const renamed = {
      ...goModels,
      models: goModels.models.map((model) => (model.id === 'deepseek-v4.1-flash' ? { ...model, name: 'DeepSeek V4.1' } : model)),
    };
    const selection = readSummarySelection(data({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningLevel: 'max' }, [renamed]));

    expect(selection.modelMissing).toBe(false);
    expect(selection.model?.name).toBe('DeepSeek V4.1');
    expect(selection.model?.id).toBe('deepseek-v4.1-flash');
    expect(selection.levelMissing).toBe(false);
  });

  it('провайдер вне каталога и уровень вне модели помечаются отдельно', () => {
    const providerGone = readSummarySelection(data({ provider: 'zai', model: 'glm-5.3', reasoningLevel: 'max' }));
    expect(providerGone.providerMissing).toBe(true);
    expect(providerGone.modelMissing).toBe(true);

    const levelGone = readSummarySelection(data({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningLevel: 'xhigh' }));
    expect(levelGone.modelMissing).toBe(false);
    expect(levelGone.levelMissing).toBe(true);
  });

  it('модель без уровней и без уровня в настройках не считается сломанной', () => {
    const plain = { ...goModels, models: [{ ...goModels.models[0], levels: [] }] };
    const selection = readSummarySelection(data({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningLevel: null }, [plain]));

    expect(selection.levelMissing).toBe(false);
    expect(pickReasoningLevel(null, plain.models[0])).toBeNull();
  });

  it('null-уровень при модели с уровнями не считается сломанным выбором', () => {
    const selection = readSummarySelection(data({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningLevel: null }));

    expect(selection.levelMissing).toBe(false);
    expect(selection.model?.levels.length).toBeGreaterThan(0);
  });
});

describe('уровень при смене модели', () => {
  const [flash, kimi] = goModels.models;

  it('явный уровень сохраняется, если новая модель его знает', () => {
    expect(pickReasoningLevel('max', flash)).toBe('max');
  });

  it('неподдерживаемый уровень заменяется лучшим доступным', () => {
    expect(pickReasoningLevel('max', kimi)).toBe('high');
  });

  it('без прежнего уровня берётся лучший доступный', () => {
    expect(pickReasoningLevel(null, flash)).toBe('high');
  });
});
