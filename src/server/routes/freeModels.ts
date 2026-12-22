/** Видимость фри-моделей OpenRouter в центральной колонке.
 *  Симметрично /api/opencode-go/models/:externalId, но состояние живёт в
 *  app_settings (freeModelVisibility), потому что models видимости не хранит. */

import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { db } from '../../db/client';
import { models } from '../../db/schema';
import { setFreeModelEnabled } from '../freeModelVisibility';

export const freeModelsRoute = new Hono();

export type EnabledPayload =
  | { ok: true; enabled: boolean }
  | { ok: false; error: string };

/** Разбор тела PATCH `{ enabled: boolean }` — чекбокс панели настроек. */
export function parseEnabledPayload(body: unknown): EnabledPayload {
  if (typeof body !== 'object' || body === null) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  const value = (body as Record<string, unknown>).enabled;
  if (typeof value !== 'boolean') {
    return { ok: false, error: 'enabled must be a boolean' };
  }
  return { ok: true, enabled: value };
}

freeModelsRoute.patch('/models/:externalId', async (c) => {
  const externalId = c.req.param('externalId');

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid JSON body' }, 400);
  }

  const parsed = parseEnabledPayload(body);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  // Неизвестный id — опечатка клиента, а не повод копить мусор в настройках.
  const [known] = await db
    .select({ externalId: models.externalId })
    .from(models)
    .where(and(eq(models.provider, 'openrouter'), eq(models.externalId, externalId)))
    .limit(1);
  if (!known) return c.json({ error: `unknown model: ${externalId}` }, 404);

  const visibility = await setFreeModelEnabled(externalId, parsed.enabled);
  return c.json({ model: { externalId, enabled: parsed.enabled }, visibility });
});
