/** Shared rate-limit bucket state for every outbound host.
 *
 *  The API and the worker are two separate processes (concurrently forks
 *  them), so an in-process gate let each one spend the whole anonymous
 *  budget: www.reddit.com allows about one Atom request per 50s, both
 *  processes asked for one every 65s, and the pair produced 429s for
 *  listings and thread fetches alike. The store keeps bucket state in a
 *  directory shared by both processes; a lock file makes the read-modify-write
 *  of one bucket atomic, so two processes cannot claim the same slot. */

import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createLogger } from '../logger';

const logger = createLogger('rate-limit');

const LOCK_TIMEOUT_MS = 2_000;
const LOCK_STALE_MS = 15_000;
const LOCK_RETRY_MS = 20;
/** A state file left days ago must not keep a host cooling down after a restart. */
const MAX_COOLDOWN_MS = 2 * 60 * 60_000;

export interface BucketState {
  /** Wall clock of the last request that was let through. */
  lastRequestAt: number;
  /** No request may start before this instant (server window or adaptive ban). */
  cooldownUntil: number;
  consecutiveBlocks: number;
}

export const EMPTY_BUCKET: Readonly<BucketState> = {
  lastRequestAt: 0,
  cooldownUntil: 0,
  consecutiveBlocks: 0,
};

/** Read-modify-write of one bucket under an exclusive lock. Returning the
 *  state unchanged means "no claim": the caller re-checks and retries. */
export type BucketUpdate<T> = (state: BucketState) => { state: BucketState; result: T };

export interface BucketStore {
  read(bucket: string): Promise<BucketState>;
  update<T>(bucket: string, fn: BucketUpdate<T>): Promise<T>;
}

/** In-process store: unit tests and the fallback when the shared directory is
 *  not writable. Updates run synchronously, so one event loop cannot interleave
 *  two read-modify-writes. */
export class MemoryBucketStore implements BucketStore {
  private readonly buckets = new Map<string, BucketState>();

  async read(bucket: string): Promise<BucketState> {
    return this.buckets.get(bucket) ?? { ...EMPTY_BUCKET };
  }

  async update<T>(bucket: string, fn: BucketUpdate<T>): Promise<T> {
    const { state, result } = fn(this.buckets.get(bucket) ?? { ...EMPTY_BUCKET });

    this.buckets.set(bucket, state);

    return result;
  }
}

/** Cross-process store: one JSON file per host plus a lock file. A broken or
 *  unwritable directory degrades the whole store to memory instead of failing
 *  fetches. */
export class FileBucketStore implements BucketStore {
  private readonly memory = new MemoryBucketStore();
  private isDegraded = false;

  constructor(
    private readonly dir: string,
    private readonly lockTimeoutMs: number = LOCK_TIMEOUT_MS,
    private readonly lockStaleMs: number = LOCK_STALE_MS,
  ) {}

  async read(bucket: string): Promise<BucketState> {
    if (this.isDegraded) return this.memory.read(bucket);

    try {
      return this.parseState(await readFile(this.statePath(bucket), 'utf8'));
    } catch (error) {
      if (isMissing(error)) return { ...EMPTY_BUCKET };

      this.degrade(error);

      return this.memory.read(bucket);
    }
  }

  async update<T>(bucket: string, fn: BucketUpdate<T>): Promise<T> {
    if (this.isDegraded) return this.memory.update(bucket, fn);

    try {
      return await this.withLock(bucket, async () => {
        const state = await this.readLocked(bucket);
        const { state: next, result } = fn(state);
        await this.writeLocked(bucket, next);

        return result;
      });
    } catch (error) {
      this.degrade(error);

      return this.memory.update(bucket, fn);
    }
  }

  private async readLocked(bucket: string): Promise<BucketState> {
    try {
      return this.parseState(await readFile(this.statePath(bucket), 'utf8'));
    } catch (error) {
      if (isMissing(error)) return { ...EMPTY_BUCKET };
      throw error;
    }
  }

  private async writeLocked(bucket: string, state: BucketState): Promise<void> {
    const target = this.statePath(bucket);
    const tmp = `${target}.${process.pid}.tmp`;

    await writeFile(tmp, JSON.stringify(state));
    await rename(tmp, target);
  }

  private async withLock<T>(bucket: string, fn: () => Promise<T>): Promise<T> {
    const lockPath = `${this.statePath(bucket)}.lock`;
    const startedAt = Date.now();

    await mkdir(this.dir, { recursive: true });

    for (;;) {
      try {
        const handle = await open(lockPath, 'wx');

        try {
          return await fn();
        } finally {
          await handle.close();
          await rm(lockPath, { force: true });
        }
      } catch (error) {
        if (!isExists(error)) throw error;

        const staleMs = await stat(lockPath).then(
          (info) => Date.now() - info.mtimeMs,
          () => Number.POSITIVE_INFINITY,
        );
        if (staleMs > this.lockStaleMs) {
          await rm(lockPath, { force: true });
          continue;
        }
        if (Date.now() - startedAt > this.lockTimeoutMs) {
          throw new Error(`rate-limit state lock timeout: ${bucket}`);
        }

        await sleep(LOCK_RETRY_MS);
      }
    }
  }

  private parseState(raw: string): BucketState {
    const parsed = JSON.parse(raw) as Partial<BucketState>;
    const now = Date.now();
    const cooldownUntil = Number(parsed.cooldownUntil) || 0;

    return {
      lastRequestAt: Number(parsed.lastRequestAt) || 0,
      cooldownUntil: Math.min(cooldownUntil, now + MAX_COOLDOWN_MS),
      consecutiveBlocks: Number(parsed.consecutiveBlocks) || 0,
    };
  }

  /** Host names carry ':' for ports; keep one file per bucket readable. */
  private statePath(bucket: string): string {
    return path.join(this.dir, `${bucket.replace(/[^a-z0-9.-]/gi, '_')}.json`);
  }

  private degrade(error: unknown): void {
    if (this.isDegraded) return;

    this.isDegraded = true;
    logger.warn({ err: error, dir: this.dir }, 'rate-limit state directory unusable; pacing is process-local now');
  }
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function isExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'EEXIST';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
