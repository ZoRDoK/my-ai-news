import { and, eq, notInArray, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { sourceConfigs, sourceRefreshState } from '../db/schema';
import { fetcherConfig } from '../fetchers/config';

export type SourceDefinition = {
  sourceKey: string;
  type: 'reddit' | 'openrouter' | 'ollama' | 'x_rss' | 'github_trends' | 'opencode_go';
  name: string;
  url: string;
  subreddit?: string;
  limit: number;
  refreshIntervalMinutes: number;
};

export const sourceDefinitions: SourceDefinition[] = [
  {
    sourceKey: 'reddit-picodingagent',
    type: 'reddit',
    name: 'r/PiCodingAgent',
    url: 'https://www.reddit.com/r/PiCodingAgent/',
    subreddit: 'PiCodingAgent',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-opencodecli',
    type: 'reddit',
    name: 'r/opencodeCLI',
    url: 'https://www.reddit.com/r/opencodeCLI/',
    subreddit: 'opencodeCLI',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-opencode',
    type: 'reddit',
    name: 'r/opencode',
    url: 'https://www.reddit.com/r/opencode/',
    subreddit: 'opencode',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-localllama',
    type: 'reddit',
    name: 'r/LocalLLaMA',
    url: 'https://www.reddit.com/r/LocalLLaMA/',
    subreddit: 'LocalLLaMA',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-node',
    type: 'reddit',
    name: 'r/node',
    url: 'https://www.reddit.com/r/node/',
    subreddit: 'node',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-ai-agents',
    type: 'reddit',
    name: 'r/AI_Agents',
    url: 'https://www.reddit.com/r/AI_Agents/',
    subreddit: 'AI_Agents',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-vibecoding',
    type: 'reddit',
    name: 'r/vibecoding',
    url: 'https://www.reddit.com/r/vibecoding/',
    subreddit: 'vibecoding',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-chatgpt',
    type: 'reddit',
    name: 'r/ChatGPT',
    url: 'https://www.reddit.com/r/ChatGPT/',
    subreddit: 'ChatGPT',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-zaiglm',
    type: 'reddit',
    name: 'r/ZaiGLM',
    url: 'https://www.reddit.com/r/ZaiGLM/',
    subreddit: 'ZaiGLM',
    limit: 10,
    refreshIntervalMinutes: 60,
  },
  {
    sourceKey: 'reddit-openrouter',
    type: 'reddit',
    name: 'r/OpenRouter',
    url: 'https://www.reddit.com/r/OpenRouter/',
    subreddit: 'OpenRouter',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-singularity',
    type: 'reddit',
    name: 'r/singularity',
    url: 'https://www.reddit.com/r/singularity/',
    subreddit: 'singularity',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-claudeai',
    type: 'reddit',
    name: 'r/ClaudeAI',
    url: 'https://www.reddit.com/r/ClaudeAI/',
    subreddit: 'ClaudeAI',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-openai',
    type: 'reddit',
    name: 'r/OpenAI',
    url: 'https://www.reddit.com/r/OpenAI/',
    subreddit: 'OpenAI',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-chatgptcoding',
    type: 'reddit',
    name: 'r/ChatGPTCoding',
    url: 'https://www.reddit.com/r/ChatGPTCoding/',
    subreddit: 'ChatGPTCoding',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-cursor',
    type: 'reddit',
    name: 'r/cursor',
    url: 'https://www.reddit.com/r/cursor/',
    subreddit: 'cursor',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-deepseek',
    type: 'reddit',
    name: 'r/DeepSeek',
    url: 'https://www.reddit.com/r/DeepSeek/',
    subreddit: 'DeepSeek',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-artificial',
    type: 'reddit',
    name: 'r/artificial',
    url: 'https://www.reddit.com/r/artificial/',
    subreddit: 'artificial',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-llmdevs',
    type: 'reddit',
    name: 'r/LLMDevs',
    url: 'https://www.reddit.com/r/LLMDevs/',
    subreddit: 'LLMDevs',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'reddit-codex',
    type: 'reddit',
    name: 'r/codex',
    url: 'https://www.reddit.com/r/codex/',
    subreddit: 'codex',
    limit: 10,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'openrouter-models',
    type: 'openrouter',
    name: 'OpenRouter models',
    url: process.env.OPENROUTER_MODELS_URL ?? 'https://openrouter.ai/api/v1/models',
    limit: 2,
    refreshIntervalMinutes: 360,
  },
  {
    sourceKey: 'opencode-go',
    type: 'opencode_go',
    name: 'OpenCode Go models',
    url: fetcherConfig.opencodeGoDocsUrl,
    limit: 40,
    refreshIntervalMinutes: 120,
  },
  {
    sourceKey: 'x-ollama',
    type: 'x_rss',
    name: 'Ollama on X',
    url: 'https://shitter.thepixora.com/ollama/rss',
    limit: 30,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'x-opencode',
    type: 'x_rss',
    name: 'opencode on X',
    url: process.env.X_OPENCODE_RSS_URL ?? 'https://shitter.thepixora.com/opencode/rss',
    limit: 30,
    refreshIntervalMinutes: 30,
  },
  {
    sourceKey: 'github-trends',
    type: 'github_trends',
    name: 'GitHub Trending',
    url: 'https://github.com/trending',
    limit: 15,
    refreshIntervalMinutes: 60,
  },

];

export async function syncSourceConfigs() {
  const now = new Date();
  const keys = sourceDefinitions.map((source) => source.sourceKey);

  // Stagger initial nextRunAt for sources of the same type to avoid burst scraping
  const staggerByType = new Map<string, number>();
  function staggerOffset(type: string, intervalMin: number): number {
    const idx = staggerByType.get(type) ?? 0;
    staggerByType.set(type, idx + 1);
    const totalOfType = sourceDefinitions.filter((s) => s.type === type).length;
    // Spread across the interval window
    return Math.floor((idx / Math.max(totalOfType, 1)) * intervalMin) * 60_000;
  }

  await db.transaction(async (tx) => {
    for (const source of sourceDefinitions) {
      const offset = staggerOffset(source.type, source.refreshIntervalMinutes);
      const [existing] = await tx
        .select({ nextRunAt: sourceConfigs.nextRunAt })
        .from(sourceConfigs)
        .where(eq(sourceConfigs.sourceKey, source.sourceKey));

      // Preserve existing nextRunAt if it's in the future (e.g. backoff from failures).
      // Otherwise use the staggered offset from now.
      const effectiveNextRun = existing?.nextRunAt && existing.nextRunAt > now
        ? existing.nextRunAt
        : new Date(now.getTime() + offset);

      // A user-tuned interval (set via PATCH /api/sources/:key) lives in the
      // DB and must survive re-syncs; the definition only provides the
      // default for rows that were never touched.
      const keepInterval = sql`case when ${sourceConfigs.refreshIntervalOverridden} then ${sourceConfigs.refreshIntervalMinutes} else ${source.refreshIntervalMinutes} end`;

      const [row] = await tx
        .insert(sourceConfigs)
        .values({
          sourceKey: source.sourceKey,
          type: source.type,
          name: source.name,
          url: source.url,
          subreddit: source.subreddit,
          limit: source.limit,
          refreshIntervalMinutes: source.refreshIntervalMinutes,
          nextRunAt: effectiveNextRun,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: sourceConfigs.sourceKey,
          set: {
            type: source.type,
            name: source.name,
            url: source.url,
            subreddit: source.subreddit,
            limit: source.limit,
            refreshIntervalMinutes: keepInterval,
            // enabled is user-controlled (Settings checkbox) and is NEVER
            // written here: a worker restart must not re-enable sources the
            // user switched off. New rows get the column default (true).
            nextRunAt: effectiveNextRun,
            updatedAt: now,
          },
        })
        .returning({ id: sourceConfigs.id });

      if (row) {
        await tx
          .insert(sourceRefreshState)
          .values({ sourceConfigId: row.id, updatedAt: now })
          .onConflictDoNothing();
      }
    }

    if (keys.length > 0) {
      await tx
        .update(sourceConfigs)
        .set({ enabled: false, updatedAt: now })
        .where(and(notInArray(sourceConfigs.sourceKey, keys), eq(sourceConfigs.enabled, true)));
    }
  });
}
