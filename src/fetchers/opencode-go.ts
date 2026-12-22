import * as cheerio from 'cheerio';
import type { CheerioAPI } from 'cheerio';
import { fetcherConfig } from './config';
import { defaultHttpClient, HttpClient } from './http';
import { opencodeGoModelRepository, OpencodeGoModelRow } from './repositories';
import type { RefreshResult, SourceRefresher } from './types';
import type { OpencodeGoOutputPrice, SourceConfig } from '../db/schema';
import { createLogger } from '../logger';

const logger = createLogger('opencode-go');

/** Models the product wants visible by default in the compact summary. */
export const DEFAULT_VISIBLE_MODEL_IDS: ReadonlySet<string> = new Set([
  'grok-4.6',
  'glm-5.3',
  'glm-5.3-flash',
  'gpt-5.6-luna',
  'kimi-k3',
  'qwen3.8-max',
  'qwen3.8-flash',
  'deepseek-v4.1-flash',
  'hy4-preview',
]);

/** The 28 model IDs the docs page listed when this source was introduced.
 *  Frozen on purpose: the first refresh hides every launch-time model that is
 *  not a default, so only genuinely new discoveries ever start visible. */
const KNOWN_AT_LAUNCH_MODEL_IDS: ReadonlySet<string> = new Set([
  'grok-4.6',
  'gpt-5.6-luna',
  'glm-5.3-flash',
  'glm-5.3',
  'glm-5.2',
  'glm-5.1',
  'kimi-k3',
  'kimi-k2.7-code',
  'kimi-k2.6',
  'longcat-2.0',
  'deepseek-v4.1-flash',
  'deepseek-v4-pro',
  'deepseek-v4-flash',
  'deepseek-v4-flash-vision-exp',
  'mimo-v2.5',
  'mimo-v2.5-pro',
  'minimax-m3',
  'minimax-m2.7',
  'minimax-m2.5',
  'muse-spark-1.3-contributor',
  'muse-spark-1.2-contributor',
  'qwen3.8-max',
  'qwen3.8-flash',
  'qwen3.7-max',
  'qwen3.7-plus',
  'qwen3.6-plus',
  'hy4-preview',
  'hy3',
]);

export interface ParsedOpencodeGoModel {
  externalId: string;
  name: string;
  url: string;
  /** Monthly allowance of the base Go plan (the console page also publishes
   *  Go Plus: it is a different plan, not a promo of the same number). */
  monthlyLimitUsd: number | null;
  monthlyLimitOriginalUsd: number | null;
  monthlyLimitNote: string | null;
  outputPrices: OpencodeGoOutputPrice[];
  requestsPer5h: number | null;
  requestsPer5hOriginal: number | null;
  costPerSession: number | null;
  sortOrder: number;
}

/** One model of the Go catalog endpoint (only the fields the summary reads). */
interface CatalogModel {
  id: string;
  name: string;
  outputPriceUsd: number;
  multipliers: CatalogMultiplier[];
  monthlyLimitUsd: number | null;
}

/** Price adjustment published by the endpoint. Time-window multipliers are
 *  peak pricing; a date multiplier is a scheduled price change. */
interface CatalogMultiplier {
  factor?: number;
  when?: {
    date?: { gte?: string };
    utc_days?: { in?: string[] };
    any?: { all?: MultiplierWindow[] }[];
  };
}

interface MultiplierWindow {
  utc_hours?: { gte?: string; lt?: string };
}

/** Allowances of one console row, base Go plan only. */
interface ConsoleAllowance {
  requestsPer5h: number | null;
  monthlyLimitUsd: number | null;
  /** The console prints an infinity sign for free/unlimited models. */
  unlimited: boolean;
}

const DAY_NAMES: Record<string, string> = {
  mon: 'Mon',
  tue: 'Tue',
  wed: 'Wed',
  thu: 'Thu',
  fri: 'Fri',
  sat: 'Sat',
  sun: 'Sun',
};

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Parses the Go catalog JSON, the console allowance table and the OpenCode
 *  data page into model entries. Any structural surprise
 *  throws so the worker can record the error and keep the cached rows intact. */
export class OpencodeGoParser {
  parse(modelsJson: string, consoleHtml: string, dataHtml: string, baseUrl: string): ParsedOpencodeGoModel[] {
    const catalog = this.parseCatalog(modelsJson);
    const catalogIds = new Set(catalog.map((model) => model.id));
    const allowances = this.parseConsoleAllowances(consoleHtml, catalogIds);
    const sessionCosts = this.parseSessionCosts(dataHtml);

    // The console orders models by relative request allowance, which is the
    // order the summary uses; catalog-only models keep the endpoint order after.
    const consoleOrder = new Map([...allowances.keys()].map((id, index) => [id, index]));
    const ordered = catalog.slice().sort((a, b) => {
      const left = consoleOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const right = consoleOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      return left === right ? 0 : left - right;
    });

    return ordered.map((model, index) => {
      let allowance = allowances.get(model.id);
      if (allowance && model.monthlyLimitUsd !== allowance.monthlyLimitUsd) {
        logger.warn(
          { modelId: model.id, catalogLimitUsd: model.monthlyLimitUsd, consoleLimitUsd: allowance.monthlyLimitUsd },
          'Ignoring Go console metrics: monthly limit differs from the catalog',
        );
        allowance = undefined;
      }

      return {
        externalId: model.id,
        name: model.name,
        url: baseUrl,
        monthlyLimitUsd: model.monthlyLimitUsd,
        monthlyLimitOriginalUsd: null,
        monthlyLimitNote: allowance?.unlimited ? 'Unlimited' : null,
        outputPrices: this.buildOutputPrices(model),
        requestsPer5h: allowance?.requestsPer5h ?? null,
        requestsPer5hOriginal: null,
        costPerSession: sessionCosts.get(model.id) ?? null,
        sortOrder: index,
      };
    });
  }

  /** Reads the official catalog `GET https://opencode.ai/inference/go/v1/models`:
   *  model ids, display names, token prices and the per-plan monthly allowance. */
  private parseCatalog(raw: string): CatalogModel[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('OpenCode Go models endpoint: response is not valid JSON');
    }
    const data = (parsed as { data?: unknown } | null)?.data;
    if (!Array.isArray(data) || data.length === 0) {
      throw new Error('OpenCode Go models endpoint: model list is empty');
    }

    const seen = new Set<string>();
    const models: CatalogModel[] = [];
    for (const item of data) {
      const entry = (item ?? {}) as {
        id?: unknown;
        name?: unknown;
        cost?: { text?: { output?: { price?: unknown } }; multipliers?: unknown };
        go?: { monthly_usage?: { go?: unknown } | null } | null;
      };
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!id) throw new Error('OpenCode Go models endpoint: model entry without an id');
      if (seen.has(id)) throw new Error(`OpenCode Go models endpoint: duplicate model id "${id}"`);
      seen.add(id);

      const price = entry.cost?.text?.output?.price;
      if (typeof price !== 'number' || !Number.isFinite(price)) {
        throw new Error(`OpenCode Go models endpoint: output price of "${id}" is missing or not a number`);
      }
      const usage = entry.go?.monthly_usage?.go;
      if (usage !== undefined && usage !== null && typeof usage !== 'number') {
        throw new Error(`OpenCode Go models endpoint: Go monthly usage of "${id}" is not a number`);
      }
      const multipliers = entry.cost?.multipliers ?? [];
      if (!Array.isArray(multipliers)) {
        throw new Error(`OpenCode Go models endpoint: price multipliers of "${id}" are not a list`);
      }
      const name = typeof entry.name === 'string' ? entry.name.replace(/\s+/g, ' ').trim() : '';
      models.push({
        id,
        name: name || id,
        outputPriceUsd: price,
        multipliers: multipliers as CatalogMultiplier[],
        monthlyLimitUsd: typeof usage === 'number' ? usage : null,
      });
    }
    return models;
  }

  /** Read console metrics only for catalog models. The limit is used to check
   *  that the request estimate and Unlimited label match the catalog. */
  private parseConsoleAllowances(html: string, catalogIds: ReadonlySet<string>): Map<string, ConsoleAllowance> {
    const $ = cheerio.load(html);
    const rows = $('tr[data-model][data-layer="model-row"]').toArray();
    if (rows.length === 0) {
      throw new Error('OpenCode Go console page: allowance table not found (layout changed?)');
    }

    const allowances = new Map<string, ConsoleAllowance>();
    for (const row of rows) {
      const cell = $(row);
      const id = (cell.attr('data-model') ?? '').trim();
      if (!id) throw new Error('OpenCode Go console page: allowance row without a model id');
      if (!catalogIds.has(id)) continue;
      if (allowances.has(id)) {
        throw new Error(`OpenCode Go console page: duplicate allowance row for "${id}"`);
      }
      const requests = this.allowanceValue(cell, 'requests', id);
      const limit = this.allowanceValue(cell, 'usage', id);
      allowances.set(id, {
        requestsPer5h: requests.value,
        monthlyLimitUsd: limit.value,
        unlimited: limit.unlimited,
      });
    }
    if (allowances.size === 0) {
      throw new Error('OpenCode Go: the models endpoint and the console page have no models in common');
    }
    return allowances;
  }

  /** Estimated cost of one typical session per model (OpenCode-wide averages);
   *  not every model has one, so absence is null rather than an error. */
  parseSessionCosts(dataHtml: string): Map<string, number> {
    const $ = cheerio.load(dataHtml);
    const buttons = $(
      '[data-component="session-cost"] button[data-component="token-row"][data-variant="session"]',
    ).toArray();
    if (buttons.length === 0) {
      throw new Error('OpenCode Go data page: session cost rows not found (layout changed?)');
    }
    const costs = new Map<string, number>();
    for (const button of buttons) {
      const model = $(button).find('span').text().replace(/\s+/g, ' ').trim();
      const cost = this.parseMetric($(button).find('strong').text(), 'cost per session');
      if (!model) throw new Error('OpenCode Go data page: session cost row without a model id');
      if (cost === null) {
        throw new Error(`OpenCode Go data page: session cost for "${model}" is not a number`);
      }
      costs.set(model, cost);
    }
    return costs;
  }

  /** Base output price plus one variant per published multiplier: peak windows
   *  ("Peak", ×factor) or a scheduled change ("From <date>"). Unknown shapes
   *  throw instead of being dropped silently. */
  private buildOutputPrices(model: CatalogModel): OpencodeGoOutputPrice[] {
    const base = model.outputPriceUsd;
    const peakMultipliers = model.multipliers.filter(
      (multiplier) => Array.isArray(multiplier.when?.any) && multiplier.when.any.length > 0,
    );
    const prices: OpencodeGoOutputPrice[] = [
      { label: peakMultipliers.length > 0 ? 'Off-Peak' : null, value: base, original: null, note: null },
    ];

    for (const multiplier of model.multipliers) {
      const factor = multiplier.factor;
      if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) {
        throw new Error(`OpenCode Go models endpoint: multiplier of "${model.id}" has no numeric factor`);
      }
      const when = multiplier.when ?? {};
      if (Array.isArray(when.any) && when.any.length > 0) {
        const windows = when.any.map((group) => this.formatHours(group.all, model.id)).join(', ');
        const days = this.formatDays(when.utc_days?.in);
        prices.push({
          label: 'Peak',
          value: round6(base * factor),
          original: null,
          note: [`${factor}x`, days, `${windows} UTC`].filter(Boolean).join(' '),
        });
        continue;
      }
      if (typeof when.date?.gte === 'string' && when.date.gte.trim()) {
        prices.push({
          label: `From ${when.date.gte.trim()}`,
          value: round6(base * factor),
          original: null,
          note: `${factor}x`,
        });
        continue;
      }
      throw new Error(`OpenCode Go models endpoint: unsupported price multiplier of "${model.id}"`);
    }
    return prices;
  }

  private formatHours(windows: MultiplierWindow[] | undefined, id: string): string {
    if (!Array.isArray(windows) || windows.length === 0) {
      throw new Error(`OpenCode Go models endpoint: peak window of "${id}" has no hours`);
    }
    // One window is split into bound entries: [{gte:"01:00"},{lt:"04:00"}].
    let from: string | undefined;
    let to: string | undefined;
    for (const window of windows) {
      if (typeof window.utc_hours?.gte === 'string') from = window.utc_hours.gte;
      if (typeof window.utc_hours?.lt === 'string') to = window.utc_hours.lt;
    }
    if (!from || !to) {
      throw new Error(`OpenCode Go models endpoint: peak window of "${id}" has no hour range`);
    }
    return `${from}-${to}`;
  }

  private formatDays(days: string[] | undefined): string | null {
    if (!Array.isArray(days) || days.length === 0) return null;
    const named = days.map((day) => DAY_NAMES[day] ?? day);
    if (named.length === 1) return named[0];
    return `${named[0]}-${named[named.length - 1]}`;
  }

  /** Reads the base-plan value of one allowance cell. The console prints a
   *  dollar amount ("$15"), a count ("1,700") or an infinity sign for free
   *  models; anything else fails the refresh. */
  private allowanceValue(
    $row: ReturnType<CheerioAPI>,
    type: 'requests' | 'usage',
    id: string,
  ): { value: number | null; unlimited: boolean } {
    const cell = $row.find(`td[data-allowance-type="${type}"]`).first();
    if (cell.length === 0) {
      throw new Error(`OpenCode Go console page: ${type} cell is missing for "${id}"`);
    }
    const value = cell
      .find('[data-layer="allowance"][data-plan="go"] [data-layer="current-value"]')
      .first()
      .text();
    if (!value.trim()) {
      throw new Error(`OpenCode Go console page: ${type} of "${id}" is empty (layout changed?)`);
    }
    const text = value.replace(/\s+/g, ' ').trim();
    if (text === '∞' || text.toLowerCase() === 'unlimited') return { value: null, unlimited: true };
    if (text === '-') return { value: null, unlimited: false };
    return { value: this.parseMetric(text, `${type} of "${id}"`), unlimited: false };
  }

  /** Parses "$0.60", "26,000" or the explicit absence markers ("", "-").
   *  The word "Free" maps to 0; anything else present throws: a layout change
   *  must fail the refresh instead of writing zeros or nulls over cached values. */
  private parseMetric(raw: string, what: string): number | null {
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text || text === '-') return null;
    if (text.toLowerCase() === 'free') return 0;
    const cleaned = text.replace(/[$,]/g, '');
    if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
      throw new Error(`OpenCode Go: cannot parse ${what} value "${text}"`);
    }
    return Number(cleaned);
  }
}

/** Fetches the OpenCode Go catalog, the console allowance table and the data
 *  page, then upserts the model summary. The refresh is atomic: all pages are
 *  fetched and fully parsed before anything is written, so a failure on any
 *  of them leaves the cached rows (and user visibility toggles) untouched. */
export class OpencodeGoModelsRefresher implements SourceRefresher {
  readonly sourceType = 'opencode_go' as const;

  // Applied only on insert: existing choices are preserved by the repository.
  static initialVisibility(externalId: string): boolean {
    return DEFAULT_VISIBLE_MODEL_IDS.has(externalId) || !KNOWN_AT_LAUNCH_MODEL_IDS.has(externalId);
  }

  constructor(
    private readonly http: Pick<HttpClient, 'fetchText'> = defaultHttpClient,
    private readonly parser: OpencodeGoParser = new OpencodeGoParser(),
    private readonly models: typeof opencodeGoModelRepository = opencodeGoModelRepository,
    private readonly dataUrl: string = fetcherConfig.opencodeDataUrl,
    private readonly modelsUrl: string = fetcherConfig.opencodeGoModelsUrl,
    private readonly consoleUrl: string = fetcherConfig.opencodeGoConsoleUrl,
  ) {}

  async refresh(source: SourceConfig): Promise<RefreshResult> {
    const modelsJson = await this.http.fetchText(this.modelsUrl, {
      headers: { accept: 'application/json' },
    });
    const consoleHtml = await this.http.fetchText(this.consoleUrl, {
      headers: { accept: 'text/html,application/xhtml+xml' },
    });
    const dataHtml = await this.http.fetchText(this.dataUrl, {
      headers: { accept: 'text/html,application/xhtml+xml' },
    });

    const parsed = this.parser.parse(modelsJson, consoleHtml, dataHtml, source.url);

    const rows: OpencodeGoModelRow[] = parsed.map((model) => ({
      sourceConfigId: source.id,
      externalId: model.externalId,
      name: model.name,
      url: model.url,
      monthlyLimitUsd: model.monthlyLimitUsd,
      monthlyLimitOriginalUsd: model.monthlyLimitOriginalUsd,
      monthlyLimitNote: model.monthlyLimitNote,
      outputPrices: model.outputPrices,
      requestsPer5h: model.requestsPer5h,
      requestsPer5hOriginal: model.requestsPer5hOriginal,
      costPerSession: model.costPerSession,
      visible: OpencodeGoModelsRefresher.initialVisibility(model.externalId),
      sortOrder: model.sortOrder,
    }));

    await this.models.upsertMany(rows, new Date());
    return { count: rows.length };
  }
}

export const opencodeGoModelsRefresher = new OpencodeGoModelsRefresher();
