/* oxlint-disable unicorn/require-post-message-target-origin -- A worker message has a dedicated recipient. */
import { parentPort, workerData } from 'node:worker_threads';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { ShelfCoreError } from '@shelf/core';
import { loader, parse, View } from 'vega';
import { compile, type TopLevelSpec } from 'vega-lite';

import { SLIDE_CHART_LIMITS, type ChartImage, type SlideChartWork } from './chart-render.js';

const unavailable = async (): Promise<never> => {
  throw new Error('Slide charts cannot load external data.');
};

function tooLarge(message: string): never {
  throw new ShelfCoreError('LIVE_STATE_TOO_LARGE', message, { retryable: false });
}

async function chartSvg(spec: TopLevelSpec, config: SlideChartWork['config']): Promise<string> {
  const { spec: compiled } = compile(spec, { config });
  const view = new View(parse(compiled), {
    renderer: 'none',
    loader: { ...loader(), load: unavailable, sanitize: unavailable },
  });
  try {
    return await view.toSVG();
  } finally {
    view.finalize();
  }
}

function imageSize(svg: string) {
  const root = svg.slice(0, svg.indexOf('>'));
  const width = Math.ceil(Number(/\bwidth="([\d.]+)"/u.exec(root)?.[1]));
  const height = Math.ceil(Number(/\bheight="([\d.]+)"/u.exec(root)?.[1]));
  if (!(width > 0 && height > 0 && width * height <= SLIDE_CHART_LIMITS.chartPixels))
    tooLarge('A slide chart exceeds 8 million image pixels.');
  return { width, height };
}

async function rasterize(svg: string, width: number, height: number) {
  const image = await loadImage(Buffer.from(svg));
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').drawImage(image, 0, 0);
  return canvas.toBuffer('image/png');
}

async function renderCharts({ charts, rows, config }: SlideChartWork) {
  const images: ChartImage[] = [];
  let pixels = 0;
  let bytes = 0;
  for (const { spec, slot } of charts) {
    const svg = await chartSvg(
      {
        ...spec,
        width: 640,
        height: 250,
        data: { values: structuredClone(rows.get(slot) ?? []) },
      } as TopLevelSpec,
      config,
    );
    if (Buffer.byteLength(svg) > SLIDE_CHART_LIMITS.svgBytes)
      tooLarge('A slide chart exceeds 8 MiB of SVG.');
    const { width, height } = imageSize(svg);
    pixels += width * height;
    if (pixels > SLIDE_CHART_LIMITS.deckPixels)
      tooLarge('Slide charts exceed 32 million image pixels across the deck.');
    const png = await rasterize(svg, width, height);
    bytes += png.length;
    if (bytes > SLIDE_CHART_LIMITS.deckPngBytes)
      tooLarge('Slide charts exceed 16 MiB of PNG output across the deck.');
    images.push({ data: Uint8Array.from(png), width, height });
  }
  return images;
}

try {
  const images = await renderCharts(workerData as SlideChartWork);
  parentPort?.postMessage(
    { images },
    images.map(({ data }) => data.buffer),
  );
} catch (error) {
  parentPort?.postMessage(
    error instanceof ShelfCoreError
      ? { code: error.code, message: error.message }
      : { code: 'INVALID_REQUEST', message: 'A slide chart could not be rendered.' },
  );
}
