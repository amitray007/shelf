import { LIVE_TREE_LIMITS } from '@shelf/contracts';
import { ShelfCoreError } from '@shelf/core';

export function invalidLiveTree(): never {
  throw new ShelfCoreError('INVALID_REQUEST', 'The live content does not match its schema.', {
    retryable: false,
  });
}

export function liveTreeBudget() {
  let remaining = LIVE_TREE_LIMITS.nodes;
  function visit(depth: number) {
    if (depth > LIVE_TREE_LIMITS.depth || --remaining < 0)
      throw new ShelfCoreError(
        'LIVE_STATE_TOO_LARGE',
        'The live content tree exceeds its limits.',
        {
          retryable: false,
        },
      );
  }

  function json(value: unknown, depth: number) {
    visit(depth);
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
    if (typeof value === 'number' && Number.isFinite(value)) return;
    if (Array.isArray(value)) {
      for (const item of value) json(item, depth + 1);
      return;
    }
    if (typeof value !== 'object') return invalidLiveTree();
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return invalidLiveTree();
    for (const item of Object.values(value)) json(item, depth + 1);
  }

  return { visit, json };
}
