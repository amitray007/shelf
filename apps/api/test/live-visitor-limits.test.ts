import { Ajv } from 'ajv';
import { expect, it, vi } from 'vitest';

import { createFrameBudget } from '../src/live/engines/frame-budget.js';
import { validateSlotRows, validateSlotSettings } from '../src/live/slots.js';

it('caps the queued bytes and releases capacity when frames finish', () => {
  const budget = createFrameBudget(undefined, () => 0);
  expect(budget.accept(1_100_000)).toBe(true);
  expect(budget.accept(1_000_000)).toBe(false);
  budget.release(1_100_000);
  expect(budget.accept(1_000_000)).toBe(true);
});

it('reuses one compiled validator for equivalent slot schema objects', () => {
  const compile = vi.spyOn(Ajv.prototype, 'compile');
  try {
    const schema = {
      type: 'object',
      properties: { active: { type: 'boolean' }, count: { type: 'integer' } },
      required: ['active', 'count'],
    };
    validateSlotSettings({ mode: 'replace', schema });
    const same = {
      required: [...schema.required],
      properties: { count: { type: 'integer' }, active: { type: 'boolean' } },
      type: 'object',
    };
    validateSlotRows(same, [{ active: true, count: 1 }]);
    expect(() => validateSlotRows(same, [{ active: true, count: 'one' }])).toThrow(
      'The rows do not match the slot schema.',
    );
    expect(compile).toHaveBeenCalledTimes(1);
  } finally {
    compile.mockRestore();
  }
});
