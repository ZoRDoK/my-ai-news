import { defaultHttpClient, HttpClient } from './http';
import { modelRepository, ModelRow } from './repositories';
import { freeModelScanStateStore, type FreeModelScanStateStorage } from './freeModelScanState';
import { applyFreeModelScan, type FreeModelCandidate } from './freeModels';
import type { RefreshResult, SourceRefresher } from './types';
import type { SourceConfig } from '../db/schema';

interface OpenRouterModel {
  id: string;
  name?: string;
  created?: number;
  description?: string;
  context_length?: number;
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
  };
  pricing?: {
    prompt?: string;
  };
  top_provider?: {
    context_length?: number;
  };
}

interface OpenRouterResponse {
  data?: OpenRouterModel[];
}

/** Хранилище, которое нужно сканеру: цены до записи (для перехода
 *  «платная → бесплатная») и сам upsert каталога. */
type ModelStorage = Pick<typeof modelRepository, 'inputCosts' | 'upsertMany'>;

/** Fetches the OpenRouter catalogue and upserts text models, newest first.
 *  Заодно фиксирует переход «цена входа была > 0 → стала 0» в app_settings:
 *  каталог такого перехода не отдаёт, а upsert затирает прежнюю цену. */
export class OpenRouterModelsRefresher implements SourceRefresher {
  readonly sourceType = 'openrouter' as const;

  constructor(
    private readonly http: Pick<HttpClient, 'fetchJson'> = defaultHttpClient,
    private readonly models: ModelStorage = modelRepository,
    private readonly freeState: FreeModelScanStateStorage = freeModelScanStateStore,
  ) {}

  async refresh(source: SourceConfig): Promise<RefreshResult> {
    const payload = await this.http.fetchJson<OpenRouterResponse>(source.url, {
      headers: { accept: 'application/json' },
    });

    const rows = (payload.data ?? [])
      .filter((model) => this.isTextModel(model))
      .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
      .map((model, index) => ({ ...this.toRow(model, source), sortOrder: index }));

    // An empty catalogue means the API shape changed, not an empty catalogue:
    // fail the refresh so the worker records lastError instead of a silent 0.
    if (rows.length === 0) {
      throw new Error('OpenRouter returned no text models');
    }

    const seenAt = new Date();
    const savedPrices = await this.models.inputCosts('openrouter');
    const observed: FreeModelCandidate[] = rows.map((row) => ({
      externalId: row.externalId,
      inputCostPerMillion: row.inputCostPerMillion ?? null,
    }));
    const scanState = await this.freeState.load();
    const nextState = { ...scanState, ...applyFreeModelScan(scanState, savedPrices, observed, seenAt) };
    const textInputs = { ...scanState.textInputs };
    for (const model of payload.data ?? []) {
      if (!model.id) continue;
      textInputs[model.id] = this.isTextModel(model) && (model.architecture?.input_modalities ?? []).includes('text');
    }
    await this.freeState.save(nextState);

    await this.models.upsertMany(rows, seenAt);
    await this.freeState.save({ ...nextState, textInputs });
    return { count: rows.length };
  }

  private isTextModel(model: OpenRouterModel): boolean {
    return Boolean(model.id) && (model.architecture?.output_modalities ?? []).includes('text');
  }

  private toRow(model: OpenRouterModel, source: SourceConfig): Omit<ModelRow, 'sortOrder'> {
    return {
      provider: 'openrouter',
      sourceConfigId: source.id,
      externalId: model.id,
      name: model.name ?? model.id,
      url: `https://openrouter.ai/${model.id}`,
      description: model.description ?? null,
      contextLength: model.context_length ?? model.top_provider?.context_length ?? null,
      inputCostPerMillion: this.inputCostPerMillion(model.pricing?.prompt),
      createdAtSource: model.created ? new Date(model.created * 1000) : null,
    };
  }

  /** Prompt price is per token; the dashboard works in per-million terms. */
  private inputCostPerMillion(promptPrice: string | undefined): number | null {
    if (promptPrice === undefined) return null;
    const parsed = Number(promptPrice);
    if (!Number.isFinite(parsed)) return null;
    return parsed * 1_000_000;
  }
}

export const openRouterModelsRefresher = new OpenRouterModelsRefresher();
