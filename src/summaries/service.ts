/** On-demand Russian summaries: request → background generation → cached row.
 *  The cache key is (source_type, external_id), so a post summarized in the
 *  Reddit "day" mode is reused as-is when it later shows up in "week". */

import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db/client';
import { feedItems, itemSummaries, type FeedItem, type ItemSummary } from '../db/schema';
import { createLogger } from '../logger';
import type { CompletionTarget } from './catalog';
import { buildSummaryContent } from './content';
import { completeChat } from './llm';
import { buildSummaryPrompt } from './prompt';
import { resolveConfiguredSummaryTarget } from './settings';

const logger = createLogger('summaries');

export type SummarySourceType = 'reddit' | 'x_rss';

/** Summaries are only defined for feed item types that have a discussion. */
export function isSummarySourceType(value: unknown): value is SummarySourceType {
  return value === 'reddit' || value === 'x_rss';
}

/** One POST result per key from the first cache read through the status write.
 *  Pending rows left by a restart are retryable: this map starts empty. */
const running = new Map<string, Promise<ItemSummary | null>>();

export async function getItemSummary(
  sourceType: SummarySourceType,
  externalId: string,
): Promise<ItemSummary | null> {
  const [row] = await db
    .select()
    .from(itemSummaries)
    .where(and(eq(itemSummaries.sourceType, sourceType), eq(itemSummaries.externalId, externalId)))
    .limit(1);
  return row ?? null;
}

/** Returns a cached summary or starts generation without making POST wait for it. */
export function requestItemSummary(sourceType: SummarySourceType, externalId: string): Promise<ItemSummary | null> {
  const key = `${sourceType}:${externalId}`;
  const existing = running.get(key);
  if (existing) return existing;

  const pending = new Promise<ItemSummary | null>((resolve, reject) => {
    // Register the shared response before the first cache read.
    queueMicrotask(() => void run(resolve).catch(reject));
  });
  running.set(key, pending);
  return pending;

  async function run(respond: (row: ItemSummary | null) => void): Promise<void> {
    try {
      const { row, item } = await prepareSummary(sourceType, externalId);
      respond(row);
      // POST can return now, but keep the key until the final status is stored.
      if (item) await generate(item);
    } finally {
      running.delete(key);
    }
  }
}

/** A feed item accompanies only a newly started or retried generation. */
async function prepareSummary(
  sourceType: SummarySourceType,
  externalId: string,
): Promise<{ row: ItemSummary | null; item?: FeedItem }> {
  const cached = await getItemSummary(sourceType, externalId);
  if (cached?.status === 'ready') return { row: cached };

  const [item] = await db
    .select()
    .from(feedItems)
    .where(and(eq(feedItems.sourceType, sourceType), eq(feedItems.externalId, externalId)))
    .orderBy(desc(feedItems.lastSeenAt))
    .limit(1);
  if (!item) {
    logger.debug({ sourceType, externalId }, 'summary requested for unknown feed item');
    return { row: null };
  }

  const pending = { status: 'pending' as const, error: null, updatedAt: new Date() };
  const [row] = await db
    .insert(itemSummaries)
    .values({ sourceType, externalId, ...pending, summary: null, model: null })
    .onConflictDoUpdate({ target: [itemSummaries.sourceType, itemSummaries.externalId], set: pending })
    .returning();

  return { row, item };
}

// Provider messages and database errors can contain response bodies or SQL parameters.
function failureKind(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  if ('status' in error && typeof error.status === 'number') return `HTTP ${error.status}`;
  return error.constructor.name;
}

async function generate(item: FeedItem): Promise<void> {
  const { sourceType, externalId } = item;
  const key = `${sourceType}:${externalId}`;
  const match = and(eq(itemSummaries.sourceType, sourceType), eq(itemSummaries.externalId, externalId));
  let target: CompletionTarget | undefined;
  let stage = 'prepare content';
  let ready: { summary: string; model: string };
  try {
    const content = await buildSummaryContent(item);
    const prompt = buildSummaryPrompt(content);
    stage = 'resolve target';
    target = await resolveConfiguredSummaryTarget();
    stage = 'request completion';
    const completion = await completeChat(
      [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      target,
    );

    ready = { summary: completion.text, model: `${target.provider}/${target.model}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    let statusWriteFailure: string | undefined;
    try {
      await db
        .update(itemSummaries)
        .set({ status: 'error', error: message, updatedAt: new Date() })
        .where(match);
    } catch (writeError) {
      statusWriteFailure = failureKind(writeError);
    }
    logger.error(
      {
        stage,
        reason: failureKind(error),
        statusWriteFailure,
        sourceType,
        externalId,
        ...(target
          ? { provider: target.provider, requestedModel: target.model, reasoningEffort: target.reasoningEffort }
          : {}),
      },
      'summary generation failed',
    );
    return;
  }

  const values = { ...ready, status: 'ready' as const, error: null, updatedAt: new Date() };
  const saveReady = async (): Promise<void> => {
    await db.update(itemSummaries).set(values).where(match);
  };
  try {
    await saveReady().catch(saveReady);
  } catch (error) {
    // A rejected write can already have committed. Never replace it with an error row.
    logger.error({ sourceType, externalId, stage: 'save ready', reason: failureKind(error) }, 'summary ready write failed');
    return;
  }
  logger.info(`ready ${key} via ${ready.model}`);
}
