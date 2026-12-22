import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VISIBLE_MODEL_IDS,
  OpencodeGoModelsRefresher,
  OpencodeGoParser,
} from './opencode-go';
import type { OpencodeGoModelRow } from './repositories';

const modelsJson = readFileSync(new URL('./fixtures/opencode-go-models.json', import.meta.url), 'utf8');
const consoleHtml = readFileSync(new URL('./fixtures/opencode-go-console.html', import.meta.url), 'utf8');
const dataHtml = readFileSync(new URL('./fixtures/opencode-go-data.html', import.meta.url), 'utf8');

const DOCS_URL = 'https://opencode.ai/docs/console/go/';
const MODELS_URL = 'https://opencode.ai/inference/go/v1/models';
const CONSOLE_URL = 'https://opencode.ai/console/go';
const DATA_URL = 'https://opencode.ai/data';

/** Live console order: cheapest allowance first. The fixture keeps that order. */
const ORDER = [
  'kimi-k3',
  'qwen4-max',
  'gemini-4-argon',
  'hy4-preview',
  'minimax-m3.1-flash',
  'glm-5.3-flash',
  'deepseek-v4.1-flash',
  'muse-spark-1.3-contributor',
  'beam-free',
  'iceman-contributor-free',
];

const parse = () => new OpencodeGoParser().parse(modelsJson, consoleHtml, dataHtml, DOCS_URL);
const byId = (models: ReturnType<OpencodeGoParser['parse']>, id: string) => {
  const model = models.find((entry) => entry.externalId === id);
  if (!model) throw new Error(`model ${id} is missing`);
  return model;
};

/** Minimal catalog/console builders for edge cases the live fixtures do not
 *  contain (new models, broken numbers, unsupported multipliers). */
function catalog(models: unknown[]): string {
  return JSON.stringify({ object: 'list', data: models });
}

function catalogModel(
  id: string,
  price: number | string,
  options: { usage?: number | null; multipliers?: unknown[]; name?: string } = {},
) {
  return {
    id,
    name: options.name ?? id,
    cost: { text: { output: { price } }, ...(options.multipliers ? { multipliers: options.multipliers } : {}) },
    go: options.usage === undefined ? {} : { monthly_usage: { go: options.usage } },
  };
}

function consoleRow(id: string, requests: string, usage: string): string {
  const value = (plan: string, text: string) =>
    `<span class="console-go-models-value" data-layer="allowance" data-plan="${plan}">`
      + `<span data-layer="current-value">${text}</span></span>`;
  return `
  <tr data-model="${id}" data-layer="model-row">
    <th scope="row"><span class="console-go-models-name-line">
      <span class="console-go-models-model-name" data-layer="model-name" title="${id}">${id}</span>
    </span></th>
    <td aria-hidden="true"></td>
    <td data-allowance-type="requests"><div class="console-go-models-values" data-layer="requests">
      ${value('go', requests)}${value('go-plus', requests)}
    </div><span class="sr-only">Go: ${requests}</span></td>
    <td data-allowance-type="usage"><div class="console-go-models-values" data-layer="usage">
      ${value('go', usage)}${value('go-plus', usage)}
    </div><span class="sr-only">Go: ${usage}</span></td>
  </tr>`;
}

function consoleTable(rows: string[]): string {
  return `<html><body><table class="console-go-models-table" aria-label="Go and Go Plus allowances">
    <thead><tr><th>Model</th><th></th><th data-allowance-type="requests">Est. requests</th><th data-allowance-type="usage">Monthly limit</th></tr></thead>
    <tbody>${rows.join('\n')}</tbody></table></body></html>`;
}

describe('OpencodeGoParser.parse', () => {
  it('joins the catalog endpoint with the console allowance table by model id', () => {
    const models = parse();
    expect(models.map((model) => model.externalId)).toEqual(ORDER);
    expect(models.map((model) => model.sortOrder)).toEqual(ORDER.map((_, index) => index));
    expect(models.every((model) => model.url === DOCS_URL)).toBe(true);
    expect(byId(models, 'deepseek-v4.1-flash').name).toBe('DeepSeek V4.1 Flash 1017');
  });

  it('reads the Go-plan monthly limit, est. requests and session cost', () => {
    expect(byId(parse(), 'deepseek-v4.1-flash')).toMatchObject({
      monthlyLimitUsd: 100,
      monthlyLimitOriginalUsd: null,
      monthlyLimitNote: null,
      requestsPer5h: 43_300,
      requestsPer5hOriginal: null,
      costPerSession: 0.0423,
    });
    // The console prints counts with thousands separators.
    expect(byId(parse(), 'qwen4-max').requestsPer5h).toBe(463);
    expect(byId(parse(), 'muse-spark-1.3-contributor')).toMatchObject({
      monthlyLimitUsd: 60,
      requestsPer5h: 45_300,
      costPerSession: 0.0159,
    });
  });

  it('builds output price variants: base price, peak windows and scheduled changes', () => {
    const models = parse();
    expect(byId(models, 'kimi-k3').outputPrices).toEqual([{ label: null, value: 15, original: null, note: null }]);
    expect(byId(models, 'deepseek-v4.1-flash').outputPrices).toEqual([
      { label: 'Off-Peak', value: 0.6, original: null, note: null },
      { label: 'Peak', value: 1.2, original: null, note: '2x Mon-Fri 01:00-04:00, 06:00-10:00 UTC' },
    ]);
    // A dated multiplier is a scheduled price, not a peak/off-peak pair.
    expect(byId(models, 'gemini-4-argon').outputPrices).toEqual([
      { label: null, value: 10, original: null, note: null },
      { label: 'From 2026-12-01', value: 20, original: null, note: '2x' },
    ]);
  });

  it('maps free models to a zero price and an unlimited limit kept in the note', () => {
    const models = parse();
    expect(byId(models, 'beam-free')).toMatchObject({
      monthlyLimitUsd: null,
      monthlyLimitNote: 'Unlimited',
      requestsPer5h: null,
      outputPrices: [{ label: null, value: 0, original: null, note: null }],
    });
    expect(byId(models, 'iceman-contributor-free').monthlyLimitNote).toBe('Unlimited');
  });

  it('matches session costs by exact model id and ignores decoys', () => {
    const models = parse();
    // The $0.25 token-price row of glm-5.3-flash must never be read as a cost.
    expect(byId(models, 'glm-5.3-flash').costPerSession).toBe(0.0261);
    // Catalog-only rows from the data page (gpt-6-luna, mimo-v2.6-flash) are
    // not part of this fixture catalog and must not be invented.
    expect(models.some((model) => model.costPerSession === 0.25)).toBe(false);
    expect(models.some((model) => model.externalId === 'gpt-6-luna')).toBe(false);
  });

  it('leaves the request estimate empty when the console has no row for a model', () => {
    const json = catalog([
      catalogModel('brand-new-model', 1.5, { usage: 30 }),
      catalogModel('kimi-k3', 15, { usage: 15 }),
    ]);
    const models = new OpencodeGoParser().parse(json, consoleTable([consoleRow('kimi-k3', '98', '$15')]), dataHtml, DOCS_URL);
    // Console order first; catalog-only entries follow in endpoint order.
    expect(models.map((model) => model.externalId)).toEqual(['kimi-k3', 'brand-new-model']);
    expect(byId(models, 'brand-new-model')).toMatchObject({
      monthlyLimitUsd: 30,
      requestsPer5h: null,
      monthlyLimitNote: null,
    });
  });
});

describe('OpencodeGoParser.parseSessionCosts', () => {
  it('returns exactly the session rows keyed by model id', () => {
    const costs = new OpencodeGoParser().parseSessionCosts(dataHtml);
    expect([...costs.entries()]).toEqual([
      ['mimo-v2.6-flash', 0.01],
      ['gpt-6-luna', 0.0116],
      ['muse-spark-1.3-contributor', 0.0159],
      ['minimax-m3.1-flash', 0.0206],
      ['glm-5.3-flash', 0.0261],
      ['deepseek-v4.1-flash', 0.0423],
    ]);
  });

  it('throws when the session cost section is missing or empty', () => {
    expect(() => new OpencodeGoParser().parseSessionCosts('<html><body></body></html>')).toThrow(
      /session cost rows not found/,
    );
  });
});

describe('OpencodeGoParser structural failures', () => {
  it('throws when the catalog is not JSON or has an empty model list', () => {
    const parser = new OpencodeGoParser();
    expect(() => parser.parse('{', consoleHtml, dataHtml, DOCS_URL)).toThrow(/not valid JSON/);
    expect(() => parser.parse(catalog([]), consoleHtml, dataHtml, DOCS_URL)).toThrow(/model list is empty/);
  });

  it('throws when the console allowance table is gone', () => {
    expect(() => new OpencodeGoParser().parse(modelsJson, '<html><body></body></html>', dataHtml, DOCS_URL)).toThrow(
      /allowance table not found/,
    );
  });

  it('skips a retired model still listed in the console and refreshes the catalog', () => {
    const json = catalog([catalogModel('glm-5.3', 6, { usage: 500 })]);
    const html = consoleTable([consoleRow('glm-5.2', '98', '$15'), consoleRow('glm-5.3', '900', '$500')]);
    const models = new OpencodeGoParser().parse(json, html, dataHtml, DOCS_URL);

    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({ externalId: 'glm-5.3', monthlyLimitUsd: 500, requestsPer5h: 900 });
  });

  it('throws when the catalog and the console have no models in common', () => {
    const html = consoleTable([consoleRow('unknown-model', '98', '$15')]);
    expect(() => new OpencodeGoParser().parse(modelsJson, html, dataHtml, DOCS_URL)).toThrow(/no models in common/);
  });

  it('throws on a present but unparseable console value', () => {
    const html = consoleTable([consoleRow('kimi-k3', 'soon', '$15')]);
    const json = catalog([catalogModel('kimi-k3', 15, { usage: 15 })]);
    expect(() => new OpencodeGoParser().parse(json, html, dataHtml, DOCS_URL)).toThrow(/cannot parse requests/);
  });

  it('throws on a model entry without a numeric output price', () => {
    const json = catalog([catalogModel('kimi-k3', 'soon', { usage: 15 })]);
    expect(() => new OpencodeGoParser().parse(json, consoleHtml, dataHtml, DOCS_URL)).toThrow(
      /output price of "kimi-k3"/,
    );
  });

  it('throws on an unsupported price multiplier shape', () => {
    const json = catalog([
      catalogModel('kimi-k3', 15, { usage: 15, multipliers: [{ factor: 2, when: { utc_days: { in: ['mon'] } } }] }),
    ]);
    expect(() => new OpencodeGoParser().parse(json, consoleTable([consoleRow('kimi-k3', '98', '$15')]), dataHtml, DOCS_URL)).toThrow(
      /unsupported price multiplier/,
    );
  });
});

describe('OpencodeGoModelsRefresher.initialVisibility', () => {
  it('shows the nine product defaults', () => {
    expect(DEFAULT_VISIBLE_MODEL_IDS.size).toBe(9);
    for (const id of ['glm-5.3', 'kimi-k3', 'deepseek-v4.1-flash', 'hy4-preview']) {
      expect(OpencodeGoModelsRefresher.initialVisibility(id)).toBe(true);
    }
  });

  it('hides launch-time models that are not defaults', () => {
    for (const id of ['minimax-m2.7', 'muse-spark-1.2-contributor', 'hy3', 'longcat-2.0']) {
      expect(OpencodeGoModelsRefresher.initialVisibility(id)).toBe(false);
    }
  });

  it('shows genuinely new discoveries', () => {
    expect(OpencodeGoModelsRefresher.initialVisibility('gpt-6-nano')).toBe(true);
    expect(OpencodeGoModelsRefresher.initialVisibility('qwen4-max')).toBe(true);
  });
});

class FakeRepository {
  readonly calls: OpencodeGoModelRow[][] = [];

  async upsertMany(rows: OpencodeGoModelRow[]): Promise<number> {
    this.calls.push(rows);
    return rows.length;
  }
}

function makeRefresher(
  fetched: { models?: string; console?: string; data?: string },
  repo: FakeRepository,
  failingUrl?: string,
) {
  return new OpencodeGoModelsRefresher(
    {
      fetchText: async (url: string) => {
        if (url === failingUrl) throw new Error('source down');
        if (url === MODELS_URL) return fetched.models ?? modelsJson;
        if (url === CONSOLE_URL) return fetched.console ?? consoleHtml;
        if (url === DATA_URL) return fetched.data ?? dataHtml;
        throw new Error(`unexpected url: ${url}`);
      },
    },
    new OpencodeGoParser(),
    repo,
    DATA_URL,
    MODELS_URL,
    CONSOLE_URL,
  );
}

describe('OpencodeGoModelsRefresher', () => {
  const source = {
    id: 7,
    sourceKey: 'opencode-go',
    url: DOCS_URL,
    enabled: true,
    type: 'opencode_go',
  } as Parameters<OpencodeGoModelsRefresher['refresh']>[0];

  it('upserts parsed rows with insert-only visibility and console order', async () => {
    const repo = new FakeRepository();
    const result = await makeRefresher({}, repo).refresh(source);

    expect(result.count).toBe(ORDER.length);
    expect(repo.calls).toHaveLength(1);
    const rows = repo.calls[0];
    const visible = new Map(rows.map((row) => [row.externalId, row.visible]));
    // Defaults and new discoveries on…
    expect(visible.get('kimi-k3')).toBe(true);
    expect(visible.get('deepseek-v4.1-flash')).toBe(true);
    expect(visible.get('gemini-4-argon')).toBe(true);
    expect(visible.get('beam-free')).toBe(true);
    // …launch-time models outside the defaults off.
    expect(visible.get('muse-spark-1.3-contributor')).toBe(false);
    expect(rows.every((row) => row.sourceConfigId === 7 && row.url === DOCS_URL)).toBe(true);
  });

  it('writes the full catalog even when a console allowance disagrees', async () => {
    const repo = new FakeRepository();
    const models = catalog([
      catalogModel('kimi-k3.1-pro', 15, { usage: 60 }),
      catalogModel('kimi-k3', 15, { usage: 15 }),
      catalogModel('brand-new-model', 1.5, { usage: 30 }),
    ]);
    const console = consoleTable([
      consoleRow('kimi-k3.1-pro', '147', '$15'),
      consoleRow('kimi-k3', '98', '$15'),
    ]);

    await expect(makeRefresher({ models, console }, repo).refresh(source)).resolves.toEqual({ count: 3 });
    expect(repo.calls).toHaveLength(1);
    expect(repo.calls[0]).toMatchObject([
      { externalId: 'kimi-k3.1-pro', monthlyLimitUsd: 60, requestsPer5h: null, monthlyLimitNote: null },
      { externalId: 'kimi-k3', monthlyLimitUsd: 15, requestsPer5h: 98 },
      { externalId: 'brand-new-model', monthlyLimitUsd: 30, visible: true },
    ]);
  });

  it.each([MODELS_URL, CONSOLE_URL, DATA_URL])('writes nothing when %s fails', async (url) => {
    const repo = new FakeRepository();
    await expect(makeRefresher({}, repo, url).refresh(source)).rejects.toThrow('source down');
    expect(repo.calls).toHaveLength(0);
  });

  it('writes nothing when the console layout changes', async () => {
    const repo = new FakeRepository();
    await expect(makeRefresher({ console: '<html><body></body></html>' }, repo).refresh(source)).rejects.toThrow(
      /allowance table not found/,
    );
    expect(repo.calls).toHaveLength(0);
  });
});
