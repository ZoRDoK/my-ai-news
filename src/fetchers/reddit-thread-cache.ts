/** Last successfully loaded Reddit thread, one file per post.
 *
 *  Reddit's anonymous Atom feed allows roughly one request per 50s for the whole
 *  IP, so a thread load can still lose the race with the worker's listings and
 *  come back 429. Keeping the real copy of the last good load means a summary
 *  shows the actual comments of that post instead of "comments unavailable". */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fetcherConfig } from './config';
import { createLogger } from '../logger';
import type { RedditThreadComment, RedditThreadContent } from './redditOauth';

const logger = createLogger('reddit-thread');

interface CacheEntry {
  savedAt?: number;
  thread?: RedditThreadContent;
}

export class RedditThreadCache {
  constructor(
    private readonly dir: string = fetcherConfig.redditThreadCacheDir,
    private readonly ttlMs: number = fetcherConfig.redditThreadCacheTtlMs,
  ) {}

  async load(postId: string): Promise<RedditThreadContent | null> {
    if (this.ttlMs <= 0) return null;

    const raw = await readFile(this.pathFor(postId), 'utf8').catch(() => null);
    if (!raw) return null;

    try {
      const entry = JSON.parse(raw) as CacheEntry;
      const isFresh = typeof entry.savedAt === 'number' && Date.now() - entry.savedAt <= this.ttlMs;

      return isFresh && this.isThread(entry.thread) ? entry.thread : null;
    } catch (error) {
      logger.debug({ err: error, postId }, 'Reddit thread cache entry is not readable JSON');

      return null;
    }
  }

  async save(postId: string, thread: RedditThreadContent): Promise<void> {
    if (this.ttlMs <= 0) return;

    try {
      await mkdir(this.dir, { recursive: true });
      await writeFile(this.pathFor(postId), JSON.stringify({ savedAt: Date.now(), thread } satisfies CacheEntry));
    } catch (error) {
      logger.debug({ err: error, postId }, 'Reddit thread cache write failed');
    }
  }

  private pathFor(postId: string): string {
    return path.join(this.dir, `${postId.replace(/[^a-z0-9]/gi, '_')}.json`);
  }

  /** A truncated or hand-edited file must not become prompt material. */
  private isThread(value: unknown): value is RedditThreadContent {
    if (!value || typeof value !== 'object') return false;

    const thread = value as Partial<RedditThreadContent>;
    const comments = thread.comments as RedditThreadComment[] | undefined;
    if (typeof thread.title !== 'string' || typeof thread.selftext !== 'string' || typeof thread.url !== 'string') {
      return false;
    }
    if (!Array.isArray(comments)) return false;

    return comments.every((comment) => typeof comment?.body === 'string');
  }
}

export const redditThreadCache = new RedditThreadCache();
