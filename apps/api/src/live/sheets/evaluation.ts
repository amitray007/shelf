import { Worker } from 'node:worker_threads';

import { ShelfCoreError } from '@shelf/core';
import type { SheetWork, SheetWorkResult } from '@shelf/core/live/sheets/engine';

let evaluation: Promise<unknown> | undefined;

export async function evaluateSheet<T extends SheetWorkResult>(work: SheetWork): Promise<T> {
  if (evaluation !== undefined)
    throw new ShelfCoreError('SERVICE_UNAVAILABLE', 'The sheet engine is busy. Retry shortly.', {
      retryable: true,
    });
  const worker = new Worker(new URL('worker.js', import.meta.url), {
    workerData: work,
    execArgv: [],
  });
  const result = Promise.withResolvers<T>();
  const timer = setTimeout(() => {
    result.reject(
      new ShelfCoreError('SERVICE_UNAVAILABLE', 'The sheet engine timed out.', { retryable: true }),
    );
  }, 8_000);
  worker.once('message', (reply: { result: T } | { error: string; code?: unknown }) => {
    if ('result' in reply) result.resolve(reply.result);
    else
      result.reject(
        new ShelfCoreError(
          reply.code === 'LIVE_STATE_TOO_LARGE' ? reply.code : 'INVALID_REQUEST',
          work.kind === 'import'
            ? `Could not import the XLSX workbook. ${reply.error}`
            : 'The sheet engine rejected the inputs.',
          { retryable: false },
        ),
      );
  });
  worker.once('error', result.reject);
  worker.once('exit', () =>
    result.reject(new Error('The sheet worker stopped before responding.')),
  );
  evaluation = result.promise;
  try {
    return await result.promise;
  } finally {
    clearTimeout(timer);
    try {
      await worker.terminate();
    } finally {
      evaluation = undefined;
    }
  }
}
