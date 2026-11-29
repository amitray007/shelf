/* oxlint-disable unicorn/require-post-message-target-origin -- A worker message has a dedicated recipient. */
import { parentPort, workerData } from 'node:worker_threads';
import type { SheetWork } from '@shelf/core/live/sheets/engine';
import { runNodeSheetWork } from '@shelf/core/live/sheets/node';
import { validateXlsxArchive } from './xlsx-archive.js';

try {
  const work = workerData as SheetWork;
  if (work.kind === 'import') await validateXlsxArchive(work.bytes);
  parentPort?.postMessage({ result: await runNodeSheetWork(work) });
} catch (error) {
  parentPort?.postMessage({
    error: error instanceof Error ? error.message : 'The sheet engine failed.',
    code: typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined,
  });
}
