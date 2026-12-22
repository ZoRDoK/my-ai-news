// Centralised rate-limit gate for every external host this app scrapes.
//
// Every outbound fetch goes through the gate (`RateLimitGate.schedule`);
// per-host policies and live state (last request time, adaptive ban cooldown,
// consecutive block count) live in this one module.
//
// Measured limits (2026-08, empirical, direct probing + worker logs):
// - rss.xcancel.com: needs ~8s serial gap between requests; the anti-abuse
//   reply is a 200 "RSS reader not yet whitelisted!" stub (soft) or HTTP 429
//   (hard). A stub/429 puts the host into a ban window; measured window
//   ~30+ min, and it grows if you keep knocking.
// - www.reddit.com: one inflight across all subreddits, 65s serial gap, plus
//   honouring x-ratelimit-reset. Probed 2026-10-25: the anonymous budget is
//   about one request per 50s, and a burst 429 carries reset: 7 — a short
//   window, not a ban.
// - github.com / openrouter.ai / ollama.com: tolerant of a 1s serial gap; no
//   observed adaptive ban, but keep the same gate shape for consistency.
//
// Bucket state lives in a {@link BucketStore} (./rate-limit-store): a directory
// shared by the API and the worker, so the two processes pace against each
// other instead of spending the anonymous budget twice.

import { fetcherConfig, isTestEnv } from './config';
import { HttpFetchError } from './http';
import { createLogger } from '../logger';
import { FileBucketStore, MemoryBucketStore } from './rate-limit-store';
import type { BucketState, BucketStore, BucketUpdate } from './rate-limit-store';

const logger = createLogger('rate-limit');

/** Shortest cooldown taken from a 429 window header (sub-second is noise). */
const MIN_SERVER_COOLDOWN_MS = 1_000;
/** Longest cooldown taken from a 429 window header — a server hint, not a ban. */
const MAX_SERVER_COOLDOWN_MS = 120_000;
/** Inline wait floor: pacing and short windows are waited out, bans refuse. */
const MIN_INLINE_WAIT_MS = 120_000;

export interface HostPolicy {
  /** Minimum gap between consecutive requests to this host. */
  minGapMs: number;
  /** Base cooldown after a block signal; escalates ×2 on repeated blocks. */
  blockCooldownMs: number;
  /** Hard cap for the escalated cooldown. */
  blockCooldownMaxMs: number;
}

export interface HostRule extends HostPolicy {
  /** Human-readable note for the settings page: what shares the bucket and
   *  what triggers the cooldown. */
  note?: string;
}

const DEFAULT_POLICY: HostRule = {
  minGapMs: 1_000,
  blockCooldownMs: 5 * 60_000,
  blockCooldownMaxMs: 60 * 60_000,
};

/** Explicit per-host rules: measured limits live here, nowhere else. */
export const HOST_RULES: Record<string, HostRule> = {
  'nitter.kareem.one': {
    minGapMs: 10_000,
    blockCooldownMs: 5 * 60_000,
    blockCooldownMaxMs: 30 * 60_000,
    note: 'Бывшее основное RSS-зеркало X; с 30.09.2026 отдаёт 502 (origin недоступен) и оставлено в конце цепочки на случай восстановления.',
  },
  'nitter.jaydenha.uk': {
    minGapMs: 10_000,
    blockCooldownMs: 5 * 60_000,
    blockCooldownMaxMs: 30 * 60_000,
    note: 'Независимое резервное RSS-зеркало X. Отдельный бакет на хост; кулдаун основного зеркала его не блокирует. /user/rss отдельного аккаунта может отдавать пустой 200 — тогда выручает /search/rss того же хоста.',
  },
  'shitter.thepixora.com': {
    minGapMs: 10_000,
    blockCooldownMs: 5 * 60_000,
    blockCooldownMaxMs: 30 * 60_000,
    note: 'Текущее основное RSS-зеркало X (дефолт с 30.09.2026). Отдельный бакет на хост; кулдаун других зеркал его не блокирует.',
  },
  'rss.xcancel.com': {
    // X is ONE source for this app: all channels share the single request
    // window of the mirror host. A stub on any channel cools the whole X feed
    // down, and channels are refreshed serially through one bucket.
    // Cooldown caps are deliberately SHORT: a ban that does not clear in
    // ~30 min is not a rate-limit window but a flag (fingerprint/UA) that
    // pacing cannot fix — waiting hours only starves the feed. The curl
    // transport (curlTransport.ts) already avoids the JA3 flag, so long
    // caps buy nothing (2026-08-29 decision).
    minGapMs: 10_000,
    blockCooldownMs: 5 * 60_000,
    blockCooldownMaxMs: 30 * 60_000,
    note: 'Один бакет на все X-каналы: пауза и кулдаун общие. Триггер — стаб «not yet whitelisted» или 429. Первый успех сбрасывает кулдаун полностью.',
  },
  'nitter.vern.cc': {
    // nitter-compat mirror joined 2026-08-28; unprobed limits → the same
    // civil shape as the old nitter.net rule until measured otherwise.
    minGapMs: 2_000,
    blockCooldownMs: 2 * 60_000,
    blockCooldownMaxMs: 15 * 60_000,
    note: 'Зеркало nitter, флапает 429. Бакет общий для всех X-каналов.',
  },
  'api.x.com': {
    // Guest (bearer-only) GraphQL flow: anonymous reads are rate-limited per
    // IP; a 3-4s serial gap keeps the 3 X channels clear of 429s. A 429 here
    // falls the channel back to the RSS mirror chain, so the cooldown only
    // stops the guest path from hammering while limited.
    minGapMs: 4_000,
    blockCooldownMs: 5 * 60_000,
    blockCooldownMaxMs: 15 * 60_000,
    note: 'Гостевой GraphQL X (xGuest.ts) — только этот путь, RSS-зеркала ходят на другие хосты. 429 → канал уходит на RSS-фолбэк.',
  },
  'www.reddit.com': {
    // One inflight across all subreddits; Reddit itself reports the window via
    // x-ratelimit-reset (passed as reportBlock's cooldown override). The 65s
    // serial gap is the measured value that keeps anonymous RSS off the 429s.
    // Real 429s clear within minutes — a 15-min host-wide slam caused
    // day-long stalls when several channels came due inside one window.
    minGapMs: 65_000,
    blockCooldownMs: 5 * 60_000,
    blockCooldownMaxMs: 30 * 60_000,
    note: 'Одновременно только один запрос к reddit.com на все сабреддиты. Кулдаун при 429 берётся из заголовка x-ratelimit-reset, иначе — адаптивный.',
  },
};

export class RateLimitedError extends Error {
  constructor(
    public readonly url: string,
    public readonly remainingMs: number,
  ) {
    super(`rate-limited: ${url} cooling down for another ${Math.ceil(remainingMs / 1000)}s`);
    this.name = 'RateLimitedError';
  }
}

/** Owns the pacing of every outbound bucket: one claim per host slot, shared by
 *  all refreshers of the process and, through the store, by the other process. */
export class RateLimitGate {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly gapScale: number;
  private readonly bypassBanWindows = isTestEnv;
  /** Last state this process saw per bucket — only for the sync accessors. */
  private readonly seen = new Map<string, BucketState>();

  /** \`gapScale\` overrides the config multiplier; tests need real pacing to
   *  prove that two processes share one bucket. */
  constructor(
    private readonly store: BucketStore = defaultBucketStore(),
    options: { gapScale?: number } = {},
  ) {
    this.gapScale = options.gapScale ?? fetcherConfig.gapScale;
  }

  /** Remaining ms of an active ban window (0 when none). Sync by design: this
   *  is a hint for callers that schedule other work; the authoritative check
   *  happens in `claim` against the shared store. */
  cooldownRemainingMs(url: string): number {
    const state = this.seen.get(this.bucketKeyFor(url));

    return state ? Math.max(0, state.cooldownUntil - Date.now()) : 0;
  }

  isCoolingDown(url: string): boolean {
    if (this.bypassBanWindows) return false;

    return this.cooldownRemainingMs(url) > 0;
  }

  /** Record a block signal (429/403/whitelist-stub/timeout) and escalate the
   *  cooldown so repeated knocking doesn't keep the ban window alive.
   *  `cooldownOverrideMs` lets a caller honour an explicit server instruction
   *  (e.g. Reddit's x-ratelimit-reset) instead of the adaptive window. */
  async reportBlock(url: string, cooldownOverrideMs?: number): Promise<number> {
    const rule = this.ruleFor(url);

    return this.update(this.bucketKeyFor(url), (state) => {
      const consecutiveBlocks = state.consecutiveBlocks + 1;
      const escalated = Math.min(
        rule.blockCooldownMs * 2 ** Math.min(consecutiveBlocks - 1, 6),
        rule.blockCooldownMaxMs,
      );
      const cooldown = cooldownOverrideMs ?? escalated;

      return {
        state: {
          ...state,
          consecutiveBlocks,
          cooldownUntil: Math.max(state.cooldownUntil, Date.now() + cooldown),
        },
        result: cooldown,
      };
    });
  }

  /** The server reported an exhausted window (x-ratelimit-remaining: 0) but the
   *  request itself succeeded. Honour its reset without counting a block:
   *  a successful request is not evidence of abuse. */
  async reportWindow(url: string, cooldownMs: number): Promise<void> {
    await this.update(this.bucketKeyFor(url), (state) => ({
      state: { ...state, cooldownUntil: Math.max(state.cooldownUntil, Date.now() + cooldownMs) },
      result: null,
    }));
  }

  /** Serialize and pace requests per rate-limit bucket. Callers line up on the
   *  bucket queue; short waits (pacing gap, server-advised resets up to a few
   *  minutes) are waited out inline. Only LONG bans (adaptive cooldowns like
   *  rss.xcancel.com's 30min..4h) refuse immediately with RateLimitedError so
   *  a worker slot never sleeps for hours and callers can reschedule instead. */
  async schedule<T>(url: string, fn: () => Promise<T>): Promise<T> {
    const key = this.bucketKeyFor(url);
    const run = () => this.runPaced(url, fn);

    const previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.then(run, run);
    // keep the chain alive even when a request rejects
    this.queues.set(key, next.catch(() => {}));
    return next;
  }

  /** Random 1–3s soft delay between successive fetches to the same host —
   *  anti-abuse spacing on top of the deterministic pacing gaps. */
  jitter(): Promise<void> {
    return sleep(1000 + Math.floor(Math.random() * 2000));
  }

  resetForTests(): void {
    this.seen.clear();
    this.queues.clear();
  }

  private async runPaced<T>(url: string, fn: () => Promise<T>): Promise<T> {
    const key = this.bucketKeyFor(url);
    const rule = this.ruleFor(url);
    const gapMs = this.scaleGap(rule.minGapMs);
    const inlineCapMs = Math.max(gapMs * 3, MIN_INLINE_WAIT_MS);

    await this.claim(url, key, gapMs, inlineCapMs);

    try {
      const result = await fn();
      let hadCooldown = false;

      await this.update(key, (state) => {
        hadCooldown = state.cooldownUntil > Date.now();

        return { state: { ...state, consecutiveBlocks: 0, cooldownUntil: 0 }, result: null };
      });
      if (hadCooldown) logger.info({ host: key }, 'rate-limit cooldown cleared by success');

      return result;
    } catch (error) {
      if (error instanceof RateLimitedError) throw error;
      const statusCode = error instanceof HttpFetchError ? error.statusCode : undefined;
      // A missing listing or another request-specific 4xx must not pause the host.
      if (statusCode === undefined || statusCode < 400 || statusCode >= 500
        || statusCode === 403 || statusCode === 429) {
        const cooldownMs = await this.reportBlock(url, this.cooldownFromError(error));
        logger.warn({ host: key, statusCode, cooldownMs }, 'rate-limit cooldown recorded');
      }
      throw error;
    }
  }

  /** Wait for this bucket's next free slot and take it. The slot is claimed
   *  under the store lock, so two processes never send inside one gap. */
  private async claim(url: string, key: string, gapMs: number, inlineCapMs: number): Promise<void> {
    for (;;) {
      const state = await this.read(key);
      const waitMs = Math.max(state.lastRequestAt + gapMs, this.banUntil(state)) - Date.now();

      if (waitMs > inlineCapMs) throw new RateLimitedError(url, waitMs);
      if (waitMs > 0) {
        await sleep(waitMs);
        continue;
      }

      const claimed = await this.update(key, (current) => {
        const isFree = Math.max(current.lastRequestAt + gapMs, this.banUntil(current)) <= Date.now();

        return {
          state: isFree ? { ...current, lastRequestAt: Date.now() } : current,
          result: isFree,
        };
      });
      if (claimed) return;
    }
  }

  /** Server-advised cooldown from a blocked response: x-ratelimit-reset (seconds
   *  until the window reopens) or retry-after. Reddit answers a burst 429 with
   *  reset: 7; escalating that to the adaptive 5–30 min ban starved listings and
   *  summaries for minutes after a seven-second window. */
  private cooldownFromError(error: unknown): number | undefined {
    if (!(error instanceof HttpFetchError)) return undefined;
    if (error.statusCode !== 429 && error.statusCode < 500) return undefined;

    const resetSec = Number.parseFloat(error.headers?.get('x-ratelimit-reset') ?? '');
    const retryAfterSec = Number.parseFloat(error.headers?.get('retry-after') ?? '');
    const seconds = Number.isFinite(resetSec) ? resetSec : retryAfterSec;
    if (!Number.isFinite(seconds)) return undefined;

    return Math.min(MAX_SERVER_COOLDOWN_MS, Math.max(MIN_SERVER_COOLDOWN_MS, seconds * 1000 + 500));
  }

  private async read(key: string): Promise<BucketState> {
    const state = await this.store.read(key);

    this.seen.set(key, state);

    return state;
  }

  private async update<T>(key: string, fn: BucketUpdate<T>): Promise<T> {
    const result = await this.store.update(key, fn);
    const state = await this.store.read(key);

    this.seen.set(key, state);

    return result;
  }

  private banUntil(state: BucketState): number {
    return this.bypassBanWindows ? 0 : state.cooldownUntil;
  }

  private scaleGap(ms: number): number {
    return Math.floor(ms * this.gapScale);
  }

  /** The rate-limit bucket key for a URL: its bare host. */
  private bucketKeyFor(url: string): string {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  }

  private ruleFor(url: string): HostRule {
    try {
      return HOST_RULES[new URL(url).host] ?? DEFAULT_POLICY;
    } catch {
      return DEFAULT_POLICY;
    }
  }
}

function defaultBucketStore(): BucketStore {
  // Tests must not inherit a cooldown from a previous run or from the machine.
  return isTestEnv ? new MemoryBucketStore() : new FileBucketStore(fetcherConfig.rateStateDir);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Shared production gate — one instance per process, pacing against the other
 *  process through the shared bucket store. */
export const rateLimitGate = new RateLimitGate();
