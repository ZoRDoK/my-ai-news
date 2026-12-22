import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { db } from '../../db/client';
import { opencodeGoModels } from '../../db/schema';
import { mapOpencodeGoModel } from './dashboard';

export const opencodeGoRoute = new Hono();

export type VisibilityPayload =
  | { ok: true; visible: boolean }
  | { ok: false; error: string };

/** Parses and validates a PATCH body `{ visible: boolean }` — the compact
 *  settings panel's model toggle. */
export function parseVisibilityPayload(body: unknown): VisibilityPayload {
  if (typeof body !== 'object' || body === null) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const value = (body as Record<string, unknown>).visible;
  if (typeof value !== 'boolean') {
    return { ok: false, error: 'visible must be a boolean' };
  }
  return { ok: true, visible: value };
}

/** Persist a model's visibility. The refresh upsert never touches `visible`,
 *  so a toggle survives every refresh and restart. */
opencodeGoRoute.patch('/models/:externalId', async (c) => {
  const externalId = c.req.param('externalId');

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid JSON body' }, 400);
  }

  const parsed = parseVisibilityPayload(body);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  const [updated] = await db
    .update(opencodeGoModels)
    .set({ visible: parsed.visible, updatedAt: new Date() })
    .where(eq(opencodeGoModels.externalId, externalId))
    .returning();

  if (!updated) return c.json({ error: `unknown model: ${externalId}` }, 404);
  return c.json({ model: mapOpencodeGoModel(updated) });
});
