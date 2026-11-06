import { describe, expect, it } from 'vitest';
import { checklistTone } from '../../apps/web/app/today-checklist';

describe("Phase 4 today's checklist", () => {
  it('turns each source state into done, needs attention, or not used', () => {
    expect(checklistTone('complete')).toBe('done');
    for (const state of ['missing', 'incomplete', 'stale', 'unavailable'] as const) expect(checklistTone(state)).toBe('attention');
    expect(checklistTone('disabled')).toBe('off');
    expect(checklistTone('not_applicable')).toBe('off');
  });
});
