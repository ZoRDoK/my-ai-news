import { describe, expect, it } from 'vitest';
import { parseVisibilityPayload } from './opencode-go';

describe('parseVisibilityPayload', () => {
  it('accepts both boolean values', () => {
    expect(parseVisibilityPayload({ visible: true })).toEqual({ ok: true, visible: true });
    expect(parseVisibilityPayload({ visible: false })).toEqual({ ok: true, visible: false });
  });

  it('rejects non-boolean values and non-object bodies', () => {
    expect(parseVisibilityPayload({ visible: 'true' }).ok).toBe(false);
    expect(parseVisibilityPayload({ visible: 1 }).ok).toBe(false);
    expect(parseVisibilityPayload({ visible: null }).ok).toBe(false);
    expect(parseVisibilityPayload({}).ok).toBe(false);
    expect(parseVisibilityPayload(null).ok).toBe(false);
    expect(parseVisibilityPayload('nope').ok).toBe(false);
  });
});
