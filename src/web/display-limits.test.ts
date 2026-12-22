import { afterEach, expect, it, vi } from 'vitest';
import { fetchDisplayLimits, patchDisplayLimits } from './display-limits';

afterEach(() => vi.unstubAllGlobals());

it.each([
  new Response('not found', { status: 404 }),
  new Response('<html>old API</html>'),
  Response.json({ limits: { default: 9 } }),
  Response.json({ limits: { default: 9, overrides: { source: 0 } } }),
])('does not invent editable limits from an unavailable or invalid GET', async (response) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
  await expect(fetchDisplayLimits()).rejects.toThrow();
});

it('does not confirm a full PATCH from an invalid response', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({})));
  await expect(patchDisplayLimits({ default: 9, overrides: { source: 12 } })).rejects.toThrow();
});
