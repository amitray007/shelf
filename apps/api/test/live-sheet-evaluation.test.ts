import type { SheetWork } from '@shelf/core/live/sheets/engine';
import { expect, it, vi } from 'vitest';

import { evaluateSheet } from '../src/live/sheets/evaluation.js';

vi.mock('node:worker_threads', () => ({
  Worker: class {
    readonly once = vi.fn();
    readonly terminate = vi.fn().mockResolvedValue(0);
  },
}));

it.each([
  [{ kind: 'import', bytes: new Uint8Array() }, false],
  [{ kind: 'evaluate', inputs: [] }, true],
] satisfies [SheetWork, boolean][])(
  'reports timeout retryability for $kind work',
  async (work, retryable) => {
    vi.useFakeTimers();
    try {
      const timedOut = evaluateSheet(work).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(await timedOut).toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'The sheet engine timed out.',
        retryable,
      });
    } finally {
      vi.useRealTimers();
    }
  },
);
