import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('summary default env config', () => {
  it('reads a non-default provider, model and level', async () => {
    vi.stubEnv('SUMMARY_PROVIDER', 'zai');
    vi.stubEnv('SUMMARY_MODEL', 'glm-5.3');
    vi.stubEnv('SUMMARY_REASONING_LEVEL', 'max');
    vi.resetModules();

    const { fetcherConfig } = await import('./config');

    expect(fetcherConfig.summaryDefaults).toEqual({
      provider: 'zai',
      model: 'glm-5.3',
      reasoningLevel: 'max',
    });
  });

  it('treats blank values as unset', async () => {
    vi.stubEnv('SUMMARY_PROVIDER', '  ');
    vi.stubEnv('SUMMARY_MODEL', '');
    vi.stubEnv('SUMMARY_REASONING_LEVEL', ' ');
    vi.resetModules();

    const { fetcherConfig } = await import('./config');

    expect(fetcherConfig.summaryDefaults).toEqual({
      provider: undefined,
      model: undefined,
      reasoningLevel: undefined,
    });
  });

  it('keeps optional fetcher credentials unset without env', async () => {
    vi.stubEnv('X_GUEST_BEARER', '');
    vi.stubEnv('REDDIT_OAUTH_GENERIC_CLIENT_ID', '');
    vi.resetModules();

    const { fetcherConfig } = await import('./config');

    expect(fetcherConfig.xGuestBearer).toBeUndefined();
    expect(fetcherConfig.redditGenericClientId).toBeUndefined();
  });

  it('reads optional fetcher credentials from env', async () => {
    vi.stubEnv('X_GUEST_BEARER', 'test-bearer');
    vi.stubEnv('REDDIT_OAUTH_GENERIC_CLIENT_ID', 'test-generic-client');
    vi.resetModules();

    const { fetcherConfig } = await import('./config');

    expect(fetcherConfig.xGuestBearer).toBe('test-bearer');
    expect(fetcherConfig.redditGenericClientId).toBe('test-generic-client');
  });
});

describe('Pi config path env', () => {
  it('keeps Pi paths disabled by default even with a home directory', async () => {
    vi.stubEnv('HOME', '/synthetic/home');
    vi.stubEnv('PI_DIR', '');
    vi.stubEnv('PI_AUTH_FILE', '');
    vi.resetModules();

    const { fetcherConfig } = await import('./config');

    expect(fetcherConfig.piDir).toBeUndefined();
    expect(fetcherConfig.piAuthFile).toBeUndefined();
  });

  it('uses only explicit non-blank Pi paths', async () => {
    vi.stubEnv('PI_DIR', ' /synthetic/pi ');
    vi.stubEnv('PI_AUTH_FILE', ' /synthetic/auth.json ');
    vi.resetModules();

    const { fetcherConfig } = await import('./config');

    expect(fetcherConfig.piDir).toBe('/synthetic/pi');
    expect(fetcherConfig.piAuthFile).toBe('/synthetic/auth.json');
  });

  it('does not derive an auth path from PI_DIR', async () => {
    vi.stubEnv('PI_DIR', '/synthetic/pi');
    vi.stubEnv('PI_AUTH_FILE', '');
    vi.resetModules();

    const { fetcherConfig } = await import('./config');

    expect(fetcherConfig.piDir).toBe('/synthetic/pi');
    expect(fetcherConfig.piAuthFile).toBeUndefined();
  });
});
