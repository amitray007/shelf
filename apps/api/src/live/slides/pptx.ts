import { createRequire } from 'node:module';
import type { JSONContent } from '@shelf/core/live/slides';
import type PptxGenJS from 'pptxgenjs';

import { chartDataUri, type SlideChartImages } from './chart-render.js';
import { theme } from './theme.js';

const require = createRequire(import.meta.url);
const PowerPoint = require('pptxgenjs') as typeof PptxGenJS.default;
type PowerPointDeck = InstanceType<typeof PowerPoint>;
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

function addBlock(
  page: Page,
  node: JSONContent,
  box: Box,
  images: SlideChartImages,
  tokens: Awaited<ReturnType<typeof theme>>,
  centered: boolean,
) {
  const image = images.get(node);
  if (image !== undefined) {
    const scale = Math.min(box.w / image.width, box.h / image.height);
    const w = image.width * scale;
    const h = image.height * scale;
    page.addImage({
      data: chartDataUri(image),
      x: box.x + (box.w - w) / 2,
      y: box.y + (box.h - h) / 2,
      w,
      h,
    });
    return;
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

function addSlide(
  pptx: PowerPointDeck,
  slide: JSONContent,
  images: SlideChartImages,
  tokens: Awaited<ReturnType<typeof theme>>,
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
  if (title) addBlock(page, title, { x: 0.65, y: 0.55, w: 12, h: 0.8 }, images, tokens, false);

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
      addBlock(
        page,
        node,
        {
          x: index === 1 ? 6.9 : 0.65,
          y,
          w: twoColumns ? 5.75 : 12,
          h,
        },
        images,
        tokens,
        centered,
      );
      y += h;
    }
  }
}

export async function exportPptx(
  deck: JSONContent,
  images: SlideChartImages,
  signal: AbortSignal,
): Promise<Buffer> {
  const tokens = await theme();
  const pptx = new PowerPoint();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.theme = { headFontFace: tokens.font, bodyFontFace: tokens.font };
  for (const slide of deck.content ?? []) addSlide(pptx, slide, images, tokens, signal);
  return Buffer.from(
    (await pptx.write({ outputType: 'nodebuffer', compression: true })) as Uint8Array,
  );
}
