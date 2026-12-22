import { describe, expect, it, vi } from 'vitest';

vi.mock('@hono/node-server', () => ({
  serve: vi.fn(() => ({ on: vi.fn() })),
}));

vi.mock('@hono/node-server/serve-static', () => ({
  serveStatic: vi.fn(() => async (_c: unknown, next: () => Promise<void>) => {
    await next();
  }),
}));

import { app, isAllowedMutationOrigin } from './index';

const origin = 'http://127.0.0.1:3002';

function request(path: string, init?: RequestInit): Response | Promise<Response> {
  return app.request(`${origin}${path}`, init);
}

describe('API origin boundary', () => {
  it('serves local GET without wildcard CORS headers', async () => {
    const response = await request('/api/health', { headers: { Origin: 'https://evil.example' } });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('blocks mutations from a foreign origin before reaching the route', async () => {
    const response = await request('/api/settings/display-limits', {
      method: 'PATCH',
      headers: { Origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'cross-origin mutation blocked' });
  });

  it('allows same-origin mutations', async () => {
    const response = await request('/api/unknown', { method: 'PATCH', headers: { Origin: origin } });

    expect(response.status).not.toBe(403);
  });

  it('allows same-origin browser mutations through the Vite proxy', async () => {
    const response = await request('/api/unknown', {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'same-origin' },
    });

    expect(response.status).not.toBe(403);
  });

  it('rejects a proxy-like origin when fetch metadata says cross-site', async () => {
    const response = await request('/api/unknown', {
      method: 'PATCH',
      headers: { Origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'cross-site' },
    });

    expect(response.status).toBe(403);
  });

  it('rejects opaque origins and allows origin-less local tools', async () => {
    expect((await request('/api/unknown', { method: 'POST', headers: { Origin: 'null' } })).status).toBe(403);
    expect((await request('/api/unknown', { method: 'POST' })).status).not.toBe(403);
  });

  it('accepts only valid same-origin or same-origin fetch metadata origins', () => {
    expect(isAllowedMutationOrigin(undefined, origin, undefined)).toBe(true);
    expect(isAllowedMutationOrigin(origin, origin, undefined)).toBe(true);
    expect(isAllowedMutationOrigin('http://127.0.0.1:5173', origin, 'same-origin')).toBe(true);
    expect(isAllowedMutationOrigin('https://evil.example', origin, 'cross-site')).toBe(false);
    expect(isAllowedMutationOrigin('null', origin, undefined)).toBe(false);
  });
});
