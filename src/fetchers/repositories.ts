/** Repositories for the scraped tables (feed_items, models, opencode_go_models).
 *
 *  Every refresher used to hand-roll the same insert…onConflictDoUpdate loop
 *  plus a stale-row prune, each with its own copy of the column lists and
 *  `any`-typed transactions. The persistence concerns now live here once:
 *  refreshers map source payloads into rows and delegate. */

import { and, eq, inArray, isNotNull, notInArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { feedItems, models, modelProviderEnum, opencodeGoModels } from '../db/schema';
import type { OpencodeGoModel, OpencodeGoOutputPrice } from '../db/schema';
import type { SourceType } from './types';

export type ModelProvider = typeof modelProviderEnum.enumValues[number];

/** Drizzle transaction handle — typed instead of the previous `any`. */
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A feed item ready for persistence; `mode` is '' for sources without modes
 *  (x_rss, github_trends) and a RedditMode for reddit. */
export interface FeedItemRow {
  sourceConfigId: number;
  externalId: string;
  sourceType: SourceType;
  mode: string;
  title: string;
  body: string | null;
  url: string;
  score: number | null;
  commentsCount: number | null;
  sortOrder: number;
  publishedAt: Date | null;
}

export class FeedItemRepository {
  /** Like/score values already stored for a source's items (x_rss likes are
   *  enriched at refresh time), keyed by externalId — the cache that keeps
   *  enrichment incremental instead of re-fetching every listing row. */
  async knownScores(sourceConfigId: number): Promise<Map<string, number>> {
    const rows = await db
      .select({ externalId: feedItems.externalId, score: feedItems.score })
      .from(feedItems)
      .where(and(eq(feedItems.sourceConfigId, sourceConfigId), isNotNull(feedItems.score)));
    return new Map(rows.map((row) => [row.externalId, row.score as number]));
  }

  /** Newest stored publishedAt of a source — the freshness floor that
   *  keeps a stale listing (cached mirror or guest endpoint) from replacing
   *  and pruning newer stored rows. */
  async newestPublishedAt(sourceConfigId: number): Promise<Date | null> {
    const [row] = await db
      .select({ newest: sql<Date | null>`max(${feedItems.publishedAt})` })
      .from(feedItems)
      .where(eq(feedItems.sourceConfigId, sourceConfigId));
    return row?.newest ? new Date(row.newest) : null;
  }

  /** Upsert fresh rows, then prune rows of the same source whose listing was
   *  fetched in this pass but whose id did not come back. Only modes present
   *  in `rows` are pruned, so an empty response can never wipe saved data.
   *  Callers validate non-empty rows first (they own the domain message). */
  async replaceForSource(rows: FeedItemRow[], fetchedAt: Date): Promise<void> {
    await db.transaction(async (tx) => {
      await this.upsertMany(tx, rows, fetchedAt);
      await this.deleteStale(tx, rows);
    });
  }

  private async upsertMany(tx: Tx, rows: FeedItemRow[], fetchedAt: Date): Promise<void> {
    for (const row of rows) {
      const touch = { lastSeenAt: fetchedAt, updatedAt: fetchedAt };
      await tx
        .insert(feedItems)
        .values({ ...row, ...touch })
        .onConflictDoUpdate({
          target: [feedItems.sourceConfigId, feedItems.externalId, feedItems.mode],
          set: {
            title: row.title,
            body: row.body,
            url: row.url,
            score: row.score,
            commentsCount: row.commentsCount,
            sortOrder: row.sortOrder,
            publishedAt: row.publishedAt,
            ...touch,
          },
        });
    }
  }

  private async deleteStale(tx: Tx, rows: FeedItemRow[]): Promise<void> {
    const source = rows[0];
    const modes = [...new Set(rows.map((row) => row.mode))];

    for (const mode of modes) {
      const keepIds = rows.filter((row) => row.mode === mode).map((row) => row.externalId);
      await tx.delete(feedItems).where(
        and(
          eq(feedItems.sourceConfigId, source.sourceConfigId),
          eq(feedItems.sourceType, source.sourceType),
          eq(feedItems.mode, mode),
          notInArray(feedItems.externalId, keepIds),
        ),
      );
    }
  }
}

/** A model entry ready for persistence (ollama / openrouter). */
export interface ModelRow {
  provider: ModelProvider;
  sourceConfigId: number | null;
  externalId: string;
  name: string;
  url: string;
  description: string | null;
  contextLength?: number | null;
  inputCostPerMillion?: number | null;
  sortOrder: number;
  createdAtSource: Date | null;
}

export class ModelRepository {
  /** Входные цены, уже сохранённые для провайдера, — база для детекции
   *  перехода «платная → бесплатная» в сканере OpenRouter: upsert
   *  перезаписывает цену, поэтому читать её нужно до записи. */
  async inputCosts(provider: ModelProvider): Promise<Map<string, number | null>> {
    const rows = await db
      .select({ externalId: models.externalId, inputCostPerMillion: models.inputCostPerMillion })
      .from(models)
      .where(eq(models.provider, provider));
    return new Map(rows.map((row) => [row.externalId, row.inputCostPerMillion]));
  }

  /** Upsert by (provider, externalId). Models are never pruned: disappearing
   *  from a scrape page is not evidence that a model is gone. */
  async upsertMany(rows: ModelRow[], seenAt: Date): Promise<number> {
    await db.transaction(async (tx) => {
      for (const row of rows) {
        const values = {
          ...row,
          contextLength: row.contextLength ?? null,
          inputCostPerMillion: row.inputCostPerMillion ?? null,
          lastSeenAt: seenAt,
          updatedAt: seenAt,
        };
        await tx
          .insert(models)
          .values(values)
          .onConflictDoUpdate({
            target: [models.provider, models.externalId],
            set: {
              sourceConfigId: values.sourceConfigId,
              name: values.name,
              url: values.url,
              description: values.description,
              contextLength: values.contextLength,
              inputCostPerMillion: values.inputCostPerMillion,
              sortOrder: values.sortOrder,
              createdAtSource: values.createdAtSource,
              lastSeenAt: values.lastSeenAt,
              updatedAt: values.updatedAt,
            },
          });
      }
    });
    return rows.length;
  }
}

export const feedItemRepository = new FeedItemRepository();
export const modelRepository = new ModelRepository();

/** An OpenCode Go model entry ready for persistence. `visible` is an
 *  insert-only field — see OpencodeGoModelRepository. */
export interface OpencodeGoModelRow {
  sourceConfigId: number | null;
  externalId: string;
  name: string;
  url: string;
  monthlyLimitUsd: number | null;
  monthlyLimitOriginalUsd: number | null;
  monthlyLimitNote: string | null;
  outputPrices: OpencodeGoOutputPrice[];
  requestsPer5h: number | null;
  requestsPer5hOriginal: number | null;
  costPerSession: number | null;
  visible: boolean;
  sortOrder: number;
}

/** $1.2 → «$1.2», null → «—»: компактное отображение цены в тултипе. */
const fmtUsd = (value: number | null): string => (value == null ? '—' : `$${value}`);

/** 131072 → «131072», null → «—»: счётчики и метрики без валюты. */
const fmtNum = (value: number | null): string => (value == null ? '—' : String(value));

const fmtText = (value: string | null): string => value ?? '—';

/** Постатейное сравнение вариантов цен — то же множество полей, что и в
 *  row()-сравнении SQL, поэтому JS-диф и SQL-условие не расходятся. */
const samePrices = (a: OpencodeGoOutputPrice[], b: OpencodeGoOutputPrice[]): boolean =>
  a.length === b.length
  && a.every((price, i) =>
    price.label === b[i].label
    && price.value === b[i].value
    && price.original === b[i].original
    && price.note === b[i].note);

/** Вариант цены как «Off-Peak $1.2», без подписи — просто «$2.5». */
const fmtPriceVariant = (price: OpencodeGoOutputPrice): string =>
  [price.label, fmtUsd(price.value)].filter(Boolean).join(' ');

const fmtPriceList = (prices: OpencodeGoOutputPrice[]): string => prices.map(fmtPriceVariant).join(' · ');

/** Документирует, какие именно поля изменились, для тултипа дашборда.
 *  Набор полей обязан совпадать с row()-сравнением в upsertMany — иначе
 *  data_changed_at обновится без заметки или наоборот. Новая строка
 *  помечается отдельной заметкой «новая модель». */
export function opencodeGoChangeNote(existing: OpencodeGoModel | undefined, next: OpencodeGoModelRow): string | null {
  if (!existing) return 'новая модель';

  const changes: string[] = [];
  const track = <T>(label: string, from: T, to: T, render: (value: T) => string) => {
    if (from !== to) changes.push(`${label}: ${render(from)} → ${render(to)}`);
  };

  track('название', existing.name, next.name, fmtText);
  track('ссылка', existing.url, next.url, fmtText);
  track('лимит $/мес', existing.monthlyLimitUsd, next.monthlyLimitUsd, fmtUsd);
  track('лимит до промо', existing.monthlyLimitOriginalUsd, next.monthlyLimitOriginalUsd, fmtUsd);
  track('примечание лимита', existing.monthlyLimitNote, next.monthlyLimitNote, fmtText);
  if (!samePrices(existing.outputPrices, next.outputPrices)) {
    changes.push(`выход $/1M: ${fmtPriceList(existing.outputPrices)} → ${fmtPriceList(next.outputPrices)}`);
  }
  track('запросов/5ч', existing.requestsPer5h, next.requestsPer5h, fmtNum);
  track('запросов до промо', existing.requestsPer5hOriginal, next.requestsPer5hOriginal, fmtNum);

  return changes.length > 0 ? changes.join('; ') : null;
}

async function selectExistingGo(tx: Tx, externalIds: string[]): Promise<Map<string, OpencodeGoModel>> {
  if (externalIds.length === 0) return new Map();
  const rows = await tx.select().from(opencodeGoModels).where(inArray(opencodeGoModels.externalId, externalIds));
  return new Map(rows.map((row) => [row.externalId, row]));
}

export class OpencodeGoModelRepository {
  /** Upsert by externalId. Like `models`, rows are never pruned: dropping
 *  off the docs page is not evidence a model is gone. `visible` is only set
 *  on insert — refreshes must not clobber user toggles. dataChangeNote
 *  (что именно поменялось, для тултипа) пишется тем же условным выражением,
 *  что и data_changed_at, поэтому неизменившийся рефреш не затирает дифф
 *  последнего реального изменения. */
  async upsertMany(rows: OpencodeGoModelRow[], seenAt: Date): Promise<number> {
    // NULL-safe comparison excludes refresh bookkeeping, user visibility
    // and costPerSession: that average drifts on every refresh (live
    // /data metric), so counting it would make the 24h highlight permanent.
    const hasDataChanges = sql`row(
      ${opencodeGoModels.name}, ${opencodeGoModels.url},
      ${opencodeGoModels.monthlyLimitUsd}, ${opencodeGoModels.monthlyLimitOriginalUsd},
      ${opencodeGoModels.monthlyLimitNote}, ${opencodeGoModels.outputPrices},
      ${opencodeGoModels.requestsPer5h}, ${opencodeGoModels.requestsPer5hOriginal}
    ) is distinct from row(
      excluded.name, excluded.url,
      excluded.monthly_limit_usd, excluded.monthly_limit_original_usd,
      excluded.monthly_limit_note, excluded.output_prices,
      excluded.requests_per_5h, excluded.requests_per_5h_original
    )`;

    await db.transaction(async (tx) => {
      const existingById = await selectExistingGo(tx, rows.map((row) => row.externalId));

      for (const row of rows) {
        const touch = { lastSeenAt: seenAt, updatedAt: seenAt };
        const changeNote = opencodeGoChangeNote(existingById.get(row.externalId), row);
        await tx
          .insert(opencodeGoModels)
          .values({ ...row, dataChangeNote: changeNote, ...touch, dataChangedAt: seenAt })
          .onConflictDoUpdate({
            target: opencodeGoModels.externalId,
            set: {
              sourceConfigId: row.sourceConfigId,
              name: row.name,
              url: row.url,
              monthlyLimitUsd: row.monthlyLimitUsd,
              monthlyLimitOriginalUsd: row.monthlyLimitOriginalUsd,
              monthlyLimitNote: row.monthlyLimitNote,
              outputPrices: row.outputPrices,
              requestsPer5h: row.requestsPer5h,
              requestsPer5hOriginal: row.requestsPer5hOriginal,
              costPerSession: row.costPerSession,
              dataChangedAt: sql`case when ${hasDataChanges} then excluded.data_changed_at else ${opencodeGoModels.dataChangedAt} end`,
              dataChangeNote: sql`case when ${hasDataChanges} then excluded.data_change_note else ${opencodeGoModels.dataChangeNote} end`,
              sortOrder: row.sortOrder,
              ...touch,
            },
          });
      }
    });
    return rows.length;
  }
}

export const opencodeGoModelRepository = new OpencodeGoModelRepository();
