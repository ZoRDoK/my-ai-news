import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// Keep the retired 'r4' enum value so historical rows and existing databases remain readable.
export const sourceTypeEnum = pgEnum('source_type', ['reddit', 'openrouter', 'ollama', 'x_rss', 'github_trends', 'opencode_go', 'r4']);
export const modelProviderEnum = pgEnum('model_provider', ['openrouter', 'ollama']);
export const summaryStatusEnum = pgEnum('summary_status', ['pending', 'ready', 'error']);
export const sourceConfigs = pgTable(
  'source_configs',
  {
    id: serial('id').primaryKey(),
    sourceKey: text('source_key').notNull(),
    type: sourceTypeEnum('type').notNull(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    subreddit: text('subreddit'),
    limit: integer('limit').notNull().default(10),
    refreshIntervalMinutes: integer('refresh_interval_minutes').notNull().default(60),
    refreshIntervalOverridden: boolean('refresh_interval_overridden').notNull().default(false),
    enabled: boolean('enabled').notNull().default(true),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    // Manual display order within a source type: the dashboard's "move down"
    // button swaps adjacent sources. 0 for all synced rows until the user
    // reorders, so (sort_order, id) stays the definition order by default.
    // Never written by syncSourceConfigs — user reordering must survive re-syncs.
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sourceKeyUnique: uniqueIndex('source_configs_source_key_unique').on(table.sourceKey),
    nextRunIdx: index('source_configs_next_run_idx').on(table.enabled, table.nextRunAt),
    typeIdx: index('source_configs_type_idx').on(table.type),
  }),
);

export const sourceRefreshState = pgTable('source_refresh_state', {
  sourceConfigId: integer('source_config_id')
    .primaryKey()
    .references(() => sourceConfigs.id, { onDelete: 'cascade' }),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
  lastError: text('last_error'),
  lastDurationMs: integer('last_duration_ms'),
  failureCount: integer('failure_count').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const feedItems = pgTable(
  'feed_items',
  {
    id: serial('id').primaryKey(),
    sourceConfigId: integer('source_config_id')
      .notNull()
      .references(() => sourceConfigs.id, { onDelete: 'cascade' }),
    externalId: text('external_id').notNull(),
    sourceType: sourceTypeEnum('source_type').notNull(),
    mode: text('mode'),
    title: text('title').notNull(),
    body: text('body'),
    url: text('url').notNull(),
    score: integer('score'),
    commentsCount: integer('comments_count'),
    sortOrder: integer('sort_order').notNull().default(0),
    viewed: boolean('viewed').notNull().default(false),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sourceExternalUnique: uniqueIndex('feed_items_source_external_mode_unique').on(table.sourceConfigId, table.externalId, table.mode),
    sourceSortIdx: index('feed_items_source_sort_idx').on(table.sourceConfigId, table.sortOrder),
    sourcePublishedIdx: index('feed_items_source_published_idx').on(table.sourceConfigId, table.publishedAt),
  }),
);

export const models = pgTable(
  'models',
  {
    id: serial('id').primaryKey(),
    provider: modelProviderEnum('provider').notNull(),
    sourceConfigId: integer('source_config_id').references(() => sourceConfigs.id, { onDelete: 'set null' }),
    externalId: text('external_id').notNull(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    description: text('description'),
    contextLength: integer('context_length'),
    inputCostPerMillion: doublePrecision('input_cost_per_million'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAtSource: timestamp('created_at_source', { withTimezone: true }),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    providerExternalUnique: uniqueIndex('models_provider_external_unique').on(table.provider, table.externalId),
    providerSortIdx: index('models_provider_sort_idx').on(table.provider, table.sortOrder),
    providerCreatedIdx: index('models_provider_created_idx').on(table.provider, table.createdAtSource),
  }),
);

export type SourceConfig = typeof sourceConfigs.$inferSelect;
export type NewSourceConfig = typeof sourceConfigs.$inferInsert;
export type FeedItem = typeof feedItems.$inferSelect;
export type Model = typeof models.$inferSelect;

/** On-demand Russian summary of one feed item (Reddit thread or X tweet),
 *  cached by the stable (source_type, external_id) key — NOT by feed_items.id,
 *  which changes when a post moves between Reddit modes or gets re-upserted. */
export const itemSummaries = pgTable(
  'item_summaries',
  {
    id: serial('id').primaryKey(),
    sourceType: sourceTypeEnum('source_type').notNull(),
    externalId: text('external_id').notNull(),
    status: summaryStatusEnum('status').notNull().default('pending'),
    summary: text('summary'),
    error: text('error'),
    model: text('model'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    itemKeyUnique: uniqueIndex('item_summaries_source_external_unique').on(table.sourceType, table.externalId),
  }),
);

export type ItemSummary = typeof itemSummaries.$inferSelect;

/** Key-value настройки приложения (пока только выбор модели саммаризатора). */
export const appSettings = pgTable('app_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type AppSettings = typeof appSettings.$inferSelect;

/** One priced output variant of an OpenCode Go model, in docs page order.
 *  `label` is the variant qualifier ("≤ 200K tokens", "Off-Peak"); `original`
 *  is the struck-through pre-promo value when the page shows one. */
export type OpencodeGoOutputPrice = {
  label: string | null;
  value: number | null;
  original: number | null;
  note: string | null;
};

export const opencodeGoModels = pgTable(
  'opencode_go_models',
  {
    id: serial('id').primaryKey(),
    sourceConfigId: integer('source_config_id').references(() => sourceConfigs.id, { onDelete: 'set null' }),
    externalId: text('external_id').notNull(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    monthlyLimitUsd: doublePrecision('monthly_limit_usd'),
    monthlyLimitOriginalUsd: doublePrecision('monthly_limit_original_usd'),
    monthlyLimitNote: text('monthly_limit_note'),
    outputPrices: jsonb('output_prices').$type<OpencodeGoOutputPrice[]>().notNull().default(sql`'[]'::jsonb`),
    requestsPer5h: integer('requests_per_5h'),
    requestsPer5hOriginal: integer('requests_per_5h_original'),
    costPerSession: doublePrecision('cost_per_session'),
    dataChangedAt: timestamp('data_changed_at', { withTimezone: true }),
    /** Human-readable "field: old → new" diff captured in the same upsert
     *  that bumps data_changed_at; shown in the dashboard tooltip. */
    dataChangeNote: text('data_change_note'),
    visible: boolean('visible').notNull().default(true),
    sortOrder: integer('sort_order').notNull().default(0),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    externalIdUnique: uniqueIndex('opencode_go_models_external_id_unique').on(table.externalId),
    visibleSortIdx: index('opencode_go_models_visible_sort_idx').on(table.visible, table.sortOrder),
  }),
);

export type OpencodeGoModel = typeof opencodeGoModels.$inferSelect;

// Historical R4 data is retained, but no active route or refresher reads this table.
export const r4Models = pgTable(
  'r4_models',
  {
    id: serial('id').primaryKey(),
    sourceConfigId: integer('source_config_id').references(() => sourceConfigs.id, { onDelete: 'set null' }),
    externalId: text('external_id').notNull(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    description: text('description'),
    inputUsd: doublePrecision('input_usd'),
    inputOriginalUsd: doublePrecision('input_original_usd'),
    outputUsd: doublePrecision('output_usd'),
    outputOriginalUsd: doublePrecision('output_original_usd'),
    cacheReadUsd: doublePrecision('cache_read_usd'),
    cacheReadOriginalUsd: doublePrecision('cache_read_original_usd'),
    promoNote: text('promo_note'),
    contextLabel: text('context_label'),
    maxOutputTokens: integer('max_output_tokens'),
    tokensPerSecond: doublePrecision('tokens_per_second'),
    ttftSeconds: doublePrecision('ttft_seconds'),
    dataChangedAt: timestamp('data_changed_at', { withTimezone: true }),
    /** Human-readable "field: old → new" diff captured in the same upsert
     *  that bumps data_changed_at; shown in the dashboard tooltip. */
    dataChangeNote: text('data_change_note'),
    visible: boolean('visible').notNull().default(true),
    sortOrder: integer('sort_order').notNull().default(0),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    externalIdUnique: uniqueIndex('r4_models_external_id_unique').on(table.externalId),
    visibleSortIdx: index('r4_models_visible_sort_idx').on(table.visible, table.sortOrder),
  }),
);

export type R4Model = typeof r4Models.$inferSelect;
