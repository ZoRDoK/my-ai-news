// Circuit breaker for the worker's refresh loop: before touching any source,
// verify the network is actually up with a cheap probe to a plain, always-on
// site (example.com by default). Without this, an offline machine burns every
// cycle on doomed fetches — each failing with DNS/timeout errors, stacking
// failure backoffs that then keep the sources stale long after the network
// returns.

import { createLogger } from '../logger';

const logger = createLogger('network-gate');

export type ProbeFn = (url: string, timeoutMs: number) => Promise<boolean>;

/** Any HTTP answer (even a 5xx) means the network path works; only transport
 *  errors and timeouts count as offline. HEAD keeps the probe nearly free. */
export const defaultProbe: ProbeFn = async (url, timeoutMs) => {
  try {
    await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
    return true;
  } catch (error) {
    logger.debug({ err: error, url, timeoutMs }, 'network probe failed');
    return false;
  }
};

export class NetworkGate {
  private cached: { ok: boolean; at: number } | null = null;

  constructor(
    public readonly probeUrl: string = process.env.NETWORK_PROBE_URL ?? 'https://example.com/',
    private readonly cacheMs: number = 30_000,
    private readonly probeFn: ProbeFn = defaultProbe,
  ) {}

  /** True when the probe site is reachable. Cached for `cacheMs` so the poll
   *  loop (30s) never probes more than ~once per cycle. */
  async available(): Promise<boolean> {
    if (this.cached && Date.now() - this.cached.at < this.cacheMs) return this.cached.ok;
    const ok = await this.probeFn(this.probeUrl, 5_000);
    this.cached = { ok, at: Date.now() };
    return ok;
  }

  resetForTests(): void {
    this.cached = null;
  }
}

export const networkGate = new NetworkGate();
