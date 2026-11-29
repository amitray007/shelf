import { Worker } from 'node:worker_threads';
import { LIVE_PROJECTION_BYTES, type LiveSlotRow } from '@shelf/contracts';
import { ShelfCoreError } from '@shelf/core';
import { type JSONContent, slideRecord, validateSlideChart } from '@shelf/core/live/slides';
import type { Config, TopLevelSpec } from 'vega-lite';

import { theme } from './theme.js';

export const SLIDE_CHART_LIMITS = {
  facetCells: 50,
  chartRows: 5_000,
  deckCharts: 32,
  deckRows: 25_000,
  deckInputBytes: LIVE_PROJECTION_BYTES,
  chartPixels: 8_000_000,
  deckPixels: 32_000_000,
  svgBytes: 8 * 1024 * 1024,
  deckPngBytes: 16 * 1024 * 1024,
  timeoutMs: 12_000,
  workerOldGenerationMb: 256,
  workerYoungGenerationMb: 16,
} as const;

export interface SlideExportSlot {
  fields?: ReadonlySet<string>;
  rows: LiveSlotRow[];
  byteCount: number;
}

export interface ChartImage {
  data: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
}

export type SlideChartImages = ReadonlyMap<JSONContent, ChartImage>;

export function chartDataUri({ data }: ChartImage): string {
  const png = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return `data:image/png;base64,${png.toString('base64')}`;
}

export interface SlideChartWork {
  charts: { spec: TopLevelSpec; slot: string }[];
  rows: Map<string, LiveSlotRow[]>;
  config: Config;
}

type WorkerReply =
  | { images: ChartImage[] }
  | { code: 'INVALID_REQUEST' | 'LIVE_STATE_TOO_LARGE'; message: string };

function tooLarge(message: string): never {
  throw new ShelfCoreError('LIVE_STATE_TOO_LARGE', message, { retryable: false });
}

function invalidFacet(): never {
  throw new ShelfCoreError('INVALID_REQUEST', 'A slide chart can have up to 50 facet cells.', {
    retryable: false,
  });
}

function facetCount(field: string, rows: readonly LiveSlotRow[]): number {
  const values = new Set<string>();
  for (const row of rows) {
    const value = Object.hasOwn(row, field) ? row[field] : undefined;
    if (value !== null && typeof value === 'object') {
      throw new ShelfCoreError('INVALID_REQUEST', 'Slide chart facets require scalar values.', {
        retryable: false,
      });
    }
    values.add(String(value));
    if (values.size > SLIDE_CHART_LIMITS.facetCells) invalidFacet();
  }
  return Math.max(1, values.size);
}

function validateFacets(spec: Record<string, unknown>, rows: readonly LiveSlotRow[]): void {
  const encoding = slideRecord(spec.encoding);
  let cells = 1;
  for (const channel of ['row', 'column']) {
    const field = slideRecord(encoding?.[channel])?.field;
    if (typeof field === 'string') cells *= facetCount(field, rows);
  }
  if (cells > SLIDE_CHART_LIMITS.facetCells) invalidFacet();
}

function* chartNodes(node: JSONContent): Generator<JSONContent> {
  if (node.type === 'chart') yield node;
  for (const child of node.content ?? []) yield* chartNodes(child);
}

function planCharts(deck: JSONContent, slots: ReadonlyMap<string, SlideExportSlot>) {
  const nodes: JSONContent[] = [];
  const charts: SlideChartWork['charts'] = [];
  const rows: SlideChartWork['rows'] = new Map();
  let rowCount = 0;
  let inputBytes = 0;
  for (const node of chartNodes(deck)) {
    const spec = slideRecord(node.attrs?.spec);
    const name = node.attrs?.slot;
    if (typeof name !== 'string') continue;
    const slot = slots.get(name);
    if (!spec || !slot || !validateSlideChart(spec, slot.fields)) continue;
    if (charts.length >= SLIDE_CHART_LIMITS.deckCharts)
      tooLarge('A slide export can render up to 32 charts.');
    if (slot.rows.length > SLIDE_CHART_LIMITS.chartRows)
      tooLarge('A slide chart can render up to 5,000 rows.');
    rowCount += slot.rows.length;
    if (rowCount > SLIDE_CHART_LIMITS.deckRows)
      tooLarge('A slide export can render up to 25,000 chart rows.');
    inputBytes += slot.byteCount;
    if (inputBytes > SLIDE_CHART_LIMITS.deckInputBytes)
      tooLarge('Slide chart inputs exceed 32 MiB across the deck.');
    validateFacets(spec, slot.rows);
    nodes.push(node);
    charts.push({ spec: spec as unknown as TopLevelSpec, slot: name });
    rows.set(name, slot.rows);
  }
  return { nodes, charts, rows };
}

async function renderOnWorker(work: SlideChartWork, signal: AbortSignal): Promise<ChartImage[]> {
  signal.throwIfAborted();
  const url = new URL('live/slides/chart-worker.js', import.meta.resolve('@shelf/api'));
  const worker = new Worker(url, {
    workerData: work,
    execArgv: [],
    env: {},
    resourceLimits: {
      maxOldGenerationSizeMb: SLIDE_CHART_LIMITS.workerOldGenerationMb,
      maxYoungGenerationSizeMb: SLIDE_CHART_LIMITS.workerYoungGenerationMb,
      stackSizeMb: 4,
    },
  });
  const result = Promise.withResolvers<ChartImage[]>();
  const abort = () => result.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => {
    result.reject(
      new ShelfCoreError('SERVICE_UNAVAILABLE', 'Slide chart rendering timed out.', {
        retryable: true,
      }),
    );
  }, SLIDE_CHART_LIMITS.timeoutMs);
  worker.once('message', (reply: WorkerReply) => {
    if ('images' in reply) result.resolve(reply.images);
    else result.reject(new ShelfCoreError(reply.code, reply.message, { retryable: false }));
  });
  worker.once('error', (error: Error & { code?: string }) => {
    if (error.code === 'ERR_WORKER_OUT_OF_MEMORY') {
      result.reject(
        new ShelfCoreError(
          'LIVE_STATE_TOO_LARGE',
          'Slide charts exceeded the worker memory limit.',
          {
            retryable: false,
          },
        ),
      );
    } else {
      result.reject(error);
    }
  });
  worker.once('exit', () =>
    result.reject(new Error('The chart worker stopped before responding.')),
  );
  try {
    return await result.promise;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    await worker.terminate();
  }
}

export async function renderSlideCharts(
  deck: JSONContent,
  slots: ReadonlyMap<string, SlideExportSlot>,
  signal: AbortSignal,
): Promise<SlideChartImages> {
  signal.throwIfAborted();
  const { nodes, charts, rows } = planCharts(deck, slots);
  const images = new Map<JSONContent, ChartImage>();
  if (charts.length === 0) return images;
  const rendered = await renderOnWorker({ charts, rows, config: (await theme()).chart }, signal);
  for (const [index, image] of rendered.entries()) {
    const node = nodes[index];
    if (node !== undefined) images.set(node, image);
  }
  return images;
}
