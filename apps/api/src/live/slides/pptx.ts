import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import type { LiveSlotRow } from '@shelf/contracts';
import { ShelfCoreError } from '@shelf/core';
import { type JSONContent, slideRecord, validateSlideChart } from '@shelf/core/live/slides';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type PptxGenJS from 'pptxgenjs';
import { loader, parse, View } from 'vega';
import { compile, type Config, type TopLevelSpec } from 'vega-lite';

interface SlideTheme {
  font: string;
  background: string;
  text: string;
  chart: Config;
}

export interface SlideExportSlot {
  fields: ReadonlySet<string>;
  rows: LiveSlotRow[];
}

const require = createRequire(import.meta.url);
const PowerPoint = require('pptxgenjs') as typeof PptxGenJS.default;
type PowerPointDeck = InstanceType<typeof PowerPoint>;
const unavailable = async (): Promise<never> => {
  throw new Error('Slide charts cannot load external data.');
};

export async function chartPng(node: JSONContent, slot: SlideExportSlot | undefined) {
  const spec = slideRecord(node.attrs?.spec);
  if (!spec || !slot || !validateSlideChart(spec, slot.fields)) return undefined;
  const { spec: compiled } = compile(
    {
      ...spec,
      width: 640,
      height: 250,
      data: { values: structuredClone(slot.rows) },
    } as TopLevelSpec,
    { config: (await theme()).chart },
  );
  const view = new View(parse(compiled), {
    renderer: 'none',
    loader: { ...loader(), load: unavailable, sanitize: unavailable },
  });
  try {
    const svg = await view.toSVG();
    const root = svg.slice(0, svg.indexOf('>'));
    const width = Math.ceil(Number(/\bwidth="([\d.]+)"/u.exec(root)?.[1]));
    const height = Math.ceil(Number(/\bheight="([\d.]+)"/u.exec(root)?.[1]));
    if (!(width > 0 && height > 0 && width * height <= 8_000_000)) {
      throw new ShelfCoreError('INVALID_REQUEST', 'A chart exceeds the export image size.', {
        retryable: false,
      });
    }
    const image = await loadImage(Buffer.from(svg));
    const canvas = createCanvas(width, height);
    canvas.getContext('2d').drawImage(image, 0, 0);
    return { data: canvas.toBuffer('image/png'), width, height };
  } finally {
    view.finalize();
  }
}

let design: Promise<SlideTheme> | undefined;
function theme(): Promise<SlideTheme> {
  return (design ??= readFile(new URL('theme.json', import.meta.url), 'utf8').then(
    (value) => JSON.parse(value) as SlideTheme,
  ));
}

function textOf(node: JSONContent): string {
  if (node.type === 'hardBreak') return '\n';
  if (node.text !== undefined) return node.text;
  const separator = ['paragraph', 'heading'].includes(node.type ?? '') ? '' : '\n';
  return (node.content ?? []).map(textOf).join(separator);
}

type Page = ReturnType<PowerPointDeck['addSlide']>;
interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

async function addBlock(
  page: Page,
  node: JSONContent,
  box: Box,
  slots: ReadonlyMap<string, SlideExportSlot>,
  tokens: SlideTheme,
  centered: boolean,
) {
  if (node.type === 'chart') {
    const image = await chartPng(node, slots.get(String(node.attrs?.slot)));
    if (image) {
      const data = `image/png;base64,${image.data.toString('base64')}`;
      const scale = Math.min(box.w / image.width, box.h / image.height);
      const w = image.width * scale;
      const h = image.height * scale;
      page.addImage({ data, x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h });
      return;
    }
  }
  const text = node.type === 'chart' ? 'No chart data' : textOf(node);
  if (!text) return;
  const heading = node.type === 'heading';
  page.addText(text, {
    ...box,
    fontFace: tokens.font,
    color: tokens.text.slice(1),
    fontSize: heading ? (centered ? 40 : 28) : 18,
    bold: heading,
    margin: 0,
    align: centered ? 'center' : 'left',
    valign: 'middle',
    fit: 'shrink',
  });
}

async function addSlide(
  pptx: PowerPointDeck,
  slide: JSONContent,
  slots: ReadonlyMap<string, SlideExportSlot>,
  tokens: SlideTheme,
  signal: AbortSignal,
) {
  const page = pptx.addSlide();
  page.background = { color: tokens.background.slice(1) };
  const blocks = slide.content ?? [];
  const layout = slide.attrs?.layout;
  const centered = layout === 'title' || layout === 'section';
  const twoColumns = layout === 'two-column';
  const title = twoColumns && blocks[0]?.type === 'heading' ? blocks[0] : undefined;
  const body = title ? blocks.slice(1) : blocks;
  const top = title ? 1.5 : centered ? 2.2 : 0.55;
  const height = centered ? 3.1 : 6.9 - top;
  if (title) await addBlock(page, title, { x: 0.65, y: 0.55, w: 12, h: 0.8 }, slots, tokens, false);

  const leftCount = twoColumns ? Math.ceil(body.length / 2) : body.length;
  const columns = [body.slice(0, leftCount), body.slice(leftCount)];
  const weight = (block: JSONContent) => (block.type === 'chart' ? 5 : 1);
  for (const [index, column] of columns.entries()) {
    let total = 0;
    for (const node of column) total += weight(node);
    let y = top;
    for (const node of column) {
      signal.throwIfAborted();
      const h = (height * weight(node)) / total;
      await addBlock(
        page,
        node,
        {
          x: index === 1 ? 6.9 : 0.65,
          y,
          w: twoColumns ? 5.75 : 12,
          h,
        },
        slots,
        tokens,
        centered,
      );
      y += h;
    }
  }
}

export async function exportPptx(
  deck: JSONContent,
  slots: ReadonlyMap<string, SlideExportSlot>,
  signal: AbortSignal,
): Promise<Buffer> {
  const tokens = await theme();
  const pptx = new PowerPoint();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.theme = { headFontFace: tokens.font, bodyFontFace: tokens.font };
  for (const slide of deck.content ?? []) await addSlide(pptx, slide, slots, tokens, signal);
  return Buffer.from(
    (await pptx.write({ outputType: 'nodebuffer', compression: true })) as Uint8Array,
  );
}
