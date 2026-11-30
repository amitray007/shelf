import { Worker } from 'node:worker_threads';

import { ShelfCoreError } from '@shelf/core';
import type { SheetWork, SheetWorkResult } from '@shelf/core/live/sheets/engine';

// One active worker and up to two waiting jobs. The worker gets eight seconds once started.
const MAX_SHEET_JOBS = 3;
const SHEET_JOB_TIMEOUT_MS = 8_000;
let tail = Promise.resolve();
let pending = 0;

export async function evaluateSheet<T extends SheetWorkResult>(work: SheetWork): Promise<T> {
  if (pending >= MAX_SHEET_JOBS)
    throw new ShelfCoreError(
      'SERVICE_UNAVAILABLE',
      'The sheet engine queue is full. Retry shortly.',
      {
        retryable: true,
      },
    );
  pending += 1;
  const result = tail
    .then(() => runSheetWorker<T>(work))
    .finally(() => {
      pending -= 1;
    });
  tail = result.then(() => undefined).catch(() => undefined);
  return result;
}

async function runSheetWorker<T extends SheetWorkResult>(work: SheetWork): Promise<T> {
  const worker = new Worker(new URL('worker.js', import.meta.url), {
    workerData: work,
    execArgv: [],
  });
  const result = Promise.withResolvers<T>();
  const timer = setTimeout(() => {
    const importing = work.kind === 'import';
    result.reject(
      new ShelfCoreError(
        importing ? 'INVALID_REQUEST' : 'SERVICE_UNAVAILABLE',
        importing
          ? 'The XLSX workbook exceeded the import time limit.'
          : 'The sheet engine timed out.',
        { retryable: !importing },
      ),
    );
  }, SHEET_JOB_TIMEOUT_MS);
  worker.once('message', (reply: { result: T } | { error: string; code?: unknown }) => {
    if ('result' in reply) result.resolve(reply.result);
    else
      result.reject(
        new ShelfCoreError(
          reply.code === 'LIVE_STATE_TOO_LARGE' ? reply.code : 'INVALID_REQUEST',
          reply.code === 'LIVE_STATE_TOO_LARGE'
            ? reply.error
            : work.kind === 'import'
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
  try {
    return await result.promise;
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
