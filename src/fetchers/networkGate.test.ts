import { describe, it, expect, vi } from 'vitest';
import { NetworkGate } from './networkGate';

describe('NetworkGate', () => {
  it('returns the probe result and caches it within the cache window', async () => {
    const probe = vi.fn(async () => true);
    const gate = new NetworkGate('https://example.com/', 30_000, probe);

    expect(await gate.available()).toBe(true);
    expect(await gate.available()).toBe(true);
    // One probe serves both calls inside the cache window.
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith('https://example.com/', 5_000);
  });

  it('reports offline when the probe rejects', async () => {
    const probe = vi.fn(async () => false);
    const gate = new NetworkGate('https://example.com/', 30_000, probe);

    expect(await gate.available()).toBe(false);
  });

  it('re-probes after the cache window expires', async () => {
    let ok = false;
    const probe = vi.fn(async () => ok);
    const gate = new NetworkGate('https://example.com/', 0, probe);

    expect(await gate.available()).toBe(false);
    ok = true;
    expect(await gate.available()).toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  });
});
