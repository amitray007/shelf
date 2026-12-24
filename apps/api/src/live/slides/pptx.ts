import { createRequire } from 'node:module';
import type { JSONContent } from '@shelf/core/live/slides';
import type PptxGenJS from 'pptxgenjs';

import { xmlText } from '../xml-text.js';
import { chartDataUri, type SlideChartImages } from './chart-render.js';
import { theme } from './theme.js';

const require = createRequire(import.meta.url);
const PowerPoint = require('pptxgenjs') as typeof PptxGenJS.default;
type PowerPointDeck = InstanceType<typeof PowerPoint>;
type Bullet = NonNullable<PptxGenJS.default.TextPropsOptions['bullet']>;

interface Line {
  text: string;
  bullet?: Bullet;
  level?: number;
}

// A zero-width bullet keeps a list item's further lines at the item's indent.
const continuation: Bullet = { characterCode: '200B' };

function textOf(node: JSONContent): string {
  if (node.type === 'hardBreak') return '\n';
  if (node.text !== undefined) return xmlText(node.text);
  return (node.content ?? []).map(textOf).join('');
}

function itemLines(item: JSONContent, marker: Bullet, level: number): Line[] {
  return (item.content ?? [])
    .flatMap((child) => textLines(child, level + 1))
    .map((line, index) => ({
      bullet: continuation,
      level,
      ...line,
      ...(index === 0 ? { bullet: marker } : {}),
    }));
}

function textLines(node: JSONContent, level = 0): Line[] {
  if (['paragraph', 'heading', 'codeBlock'].includes(node.type ?? ''))
    return textOf(node)
      .split('\n')
      .map((text) => ({ text }));
  const children = node.content ?? [];
  if (node.type !== 'bulletList' && node.type !== 'orderedList')
    return children.flatMap((child) => textLines(child, level));
  const start = typeof node.attrs?.start === 'number' ? node.attrs.start : 1;
  // DrawingML numbers lists from 1 to 32767.
  const first = Math.max(1, start);
  return children.flatMap((item, index) => {
    const marker: Bullet =
      node.type === 'orderedList'
        ? { type: 'number', numberStartAt: Math.min(first + index, 32_767) }
        : true;
    // DrawingML has nine list levels.
    return itemLines(item, marker, Math.min(level, 8));
  });
}

// pptxgenjs writes invalid XML for a paragraph with several runs, so each line is one run.
function textRuns(lines: Line[]): PptxGenJS.default.TextProps[] {
  return lines.map(({ text, bullet, level = 0 }) => ({
    text,
    options: { breakLine: true, ...(bullet ? { bullet, indentLevel: level } : {}) },
  }));
}

function tableRows(table: JSONContent): PptxGenJS.default.TableRow[] {
  return (table.content ?? []).map((row) =>
    (row.content ?? []).map((cell) => ({
      text: textLines(cell)
        .map((line) => line.text)
        .join('\n'),
      options: {
        bold: cell.type === 'tableHeader',
        colspan: Number(cell.attrs?.colspan ?? 1),
        rowspan: Number(cell.attrs?.rowspan ?? 1),
      },
    })),
  );
}

// An average 14 pt character is about 0.1 in wide, and a cell has 0.1 in margins on each side.
function wrappedLines(cell: PptxGenJS.default.TableCell, columnWidth: number): number {
  const width = columnWidth * (cell.options?.colspan ?? 1) - 0.2;
  const characters = Math.max(1, Math.floor(width * 10));
  let lines = 0;
  for (const line of String(cell.text).split('\n'))
    lines += Math.max(1, Math.ceil(line.length / characters));
  return lines;
}

// Unlike text, a table cannot shrink to its box.
function tableFits(rows: PptxGenJS.default.TableRow[], { w, h }: Box): boolean {
  let columns = 0;
  for (const cell of rows[0] ?? []) columns += cell.options?.colspan ?? 1;
  let lines = 0;
  for (const row of rows)
    lines += Math.max(1, ...row.map((cell) => wrappedLines(cell, w / columns)));
  return lines * 0.4 <= h;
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
  const style = { fontFace: tokens.font, color: tokens.text.slice(1) };
  if (node.type === 'table') {
    const rows = tableRows(node);
    if (tableFits(rows, box)) {
      const border = { pt: 1, color: style.color };
      page.addTable(rows, { x: box.x, y: box.y, w: box.w, ...style, fontSize: 14, border });
      return;
    }
  }
  const lines = node.type === 'chart' ? [{ text: 'No chart data' }] : textLines(node);
  if (!lines.some((line) => line.text)) return;
  const heading = node.type === 'heading';
  page.addText(textRuns(lines), {
    ...box,
    ...style,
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
