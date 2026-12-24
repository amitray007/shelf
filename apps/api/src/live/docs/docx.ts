import {
  Document,
  ExternalHyperlink,
  HeadingLevel,
  type ILevelsOptions,
  ImageRun,
  type IParagraphOptions,
  LevelFormat,
  Packer,
  Paragraph,
  type ParagraphChild,
  Table,
  TableCell,
  TableRow,
  TextRun,
} from 'docx';
import { LiveSlotNameSchema, type LiveSlotRow } from '@shelf/contracts';
import { ShelfCoreError } from '@shelf/core';
import { type JSONContent, slideRecord } from '@shelf/core/live/slides';
import { Value } from 'typebox/value';
import { type ExportImages, imageLabel, safeExportLink } from '../export-images.js';
import { xmlText } from '../xml-text.js';

const MAX_DOCX_TABLE_CELLS = 100_000;
const MAX_DOCX_CHART_TEXT_BYTES = 32 * 1024 * 1024;

function invalid(message: string): ShelfCoreError {
  return new ShelfCoreError('INVALID_REQUEST', message, { retryable: false });
}

function tooLarge(message: string): ShelfCoreError {
  return new ShelfCoreError('LIVE_STATE_TOO_LARGE', message, { retryable: false });
}

const headings = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
];

function inline(node: JSONContent, images: ExportImages): ParagraphChild[] {
  if (node.type === 'hardBreak') return [new TextRun({ break: 1 })];
  if (node.type === 'image') {
    const image = images.get(node);
    if (image === undefined || image.type === 'webp')
      return [new TextRun(xmlText(imageLabel(node)))];
    const { data, type, width, height } = image;
    const scale = Math.min(1, 560 / width, 640 / height);
    const alt = typeof node.attrs?.alt === 'string' ? xmlText(node.attrs.alt) : '';
    return [
      new ImageRun({
        type,
        data,
        transformation: {
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale)),
        },
        altText: { name: 'Image', title: alt, description: alt },
      }),
    ];
  }
  const { text } = node;
  if (text === undefined) return (node.content ?? []).flatMap((child) => inline(child, images));
  const marks = new Set(node.marks?.map((mark) => mark.type));
  const link = safeExportLink(node.marks?.find((mark) => mark.type === 'link')?.attrs?.href);
  const run = new TextRun({
    text: xmlText(text),
    bold: marks.has('bold'),
    italics: marks.has('italic'),
    strike: marks.has('strike'),
    ...(marks.has('code') ? { font: 'Courier New' } : {}),
    ...(marks.has('underline') ? { underline: {} } : {}),
    ...(link === undefined ? {} : { style: 'Hyperlink' }),
  });
  return link === undefined ? [run] : [new ExternalHyperlink({ link, children: [run] })];
}

function codeLines(node: JSONContent): TextRun[] {
  const code = (node.content ?? []).map((child) => child.text ?? '').join('');
  return xmlText(code)
    .split('\n')
    .map(
      (text, index) =>
        new TextRun({ text, font: 'Courier New', ...(index === 0 ? {} : { break: 1 }) }),
    );
}

function chartSlot(node: JSONContent): string {
  const slot = node.attrs?.slot;
  if (!Value.Check(LiveSlotNameSchema, slot))
    throw invalid('A document chart has an invalid slot name.');
  return slot;
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function chartFields(node: JSONContent): string[] {
  const spec = slideRecord(node.attrs?.spec);
  const fields = [
    ...new Set(
      Object.values(slideRecord(spec?.encoding) ?? {})
        .flat()
        .map((encoding) => slideRecord(encoding)?.field)
        .filter((field): field is string => typeof field === 'string'),
    ),
  ];
  if (fields.length === 0) throw invalid('A document chart has no encoded fields.');
  return fields;
}

function chartValue(row: LiveSlotRow, field: string): string {
  return cellText(Object.hasOwn(row, field) ? row[field] : undefined);
}

function chartTable(node: JSONContent, rows: readonly LiveSlotRow[]): (Paragraph | Table)[] {
  const spec = slideRecord(node.attrs?.spec);
  const fields = chartFields(node);
  const tableRow = (values: string[], header = false) =>
    new TableRow({
      tableHeader: header,
      children: values.map(
        (text) => new TableCell({ children: [new Paragraph({ text: xmlText(text) })] }),
      ),
    });
  return [
    new Paragraph({
      text:
        typeof spec?.title === 'string' && spec.title.trim()
          ? xmlText(spec.title)
          : `Chart: ${chartSlot(node)}`,
      heading: HeadingLevel.HEADING_3,
    }),
    new Table({
      rows: [
        tableRow(fields, true),
        ...rows.map((row) => tableRow(fields.map((field) => chartValue(row, field)))),
      ],
    }),
  ];
}

function checkTableBudget(
  document: JSONContent,
  slots: ReadonlyMap<string, readonly LiveSlotRow[]>,
) {
  let cells = MAX_DOCX_TABLE_CELLS;
  let chartBytes = MAX_DOCX_CHART_TEXT_BYTES;
  const pending = [document];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) break;
    for (const child of node.content ?? []) pending.push(child);
    if (node.type === 'table') {
      for (const row of node.content ?? []) cells -= row.content?.length ?? 0;
    }
    if (node.type === 'chart') {
      const fields = chartFields(node);
      const rows = slots.get(chartSlot(node)) ?? [];
      cells -= fields.length * (rows.length + 1);
      if (cells >= 0) {
        for (const field of fields) {
          chartBytes -= Buffer.byteLength(field);
          for (const row of rows) {
            chartBytes -= Buffer.byteLength(chartValue(row, field));
            if (chartBytes < 0) throw tooLarge('DOCX chart text exceeds 32 MiB.');
          }
        }
        if (chartBytes < 0) throw tooLarge('DOCX chart text exceeds 32 MiB.');
      }
    }
    if (cells < 0) throw tooLarge('DOCX tables exceed 100,000 cells.');
  }
}

interface DocxContent {
  slots: ReadonlyMap<string, readonly LiveSlotRow[]>;
  images: ExportImages;
  numberings: { reference: string; levels: ILevelsOptions[] }[];
}

interface ListPlacement {
  level: number;
  paragraph: IParagraphOptions;
}

const listIndent = (level: number) => 720 * (level + 1);

// Each ordered list gets its own numbering, so that it counts from its own start.
function listMarker(
  list: JSONContent,
  level: number,
  { numberings }: DocxContent,
): IParagraphOptions {
  if (list.type === 'bulletList') return { bullet: { level } };
  const reference = `ordered-${numberings.length}`;
  numberings.push({
    reference,
    levels: [
      {
        level,
        format: LevelFormat.DECIMAL,
        text: `%${level + 1}.`,
        start: typeof list.attrs?.start === 'number' ? list.attrs.start : 1,
        style: { paragraph: { indent: { left: listIndent(level), hanging: 360 } } },
      },
    ],
  });
  return { numbering: { reference, level } };
}

function listBlocks(list: JSONContent, content: DocxContent, level: number): (Paragraph | Table)[] {
  const marker = listMarker(list, level, content);
  const continuation = { indent: { left: listIndent(level) } };
  return (list.content ?? []).flatMap((item) =>
    (item.content ?? []).flatMap((child, index) =>
      blocks(child, content, { level, paragraph: index === 0 ? marker : continuation }),
    ),
  );
}

function tableBlock(node: JSONContent, content: DocxContent): Table {
  return new Table({
    rows: (node.content ?? []).map(
      (row) =>
        new TableRow({
          children: (row.content ?? []).map(
            (cell) =>
              new TableCell({
                children: (cell.content ?? []).flatMap((child) => blocks(child, content)),
              }),
          ),
        }),
    ),
  });
}

function textBlock(node: JSONContent, images: ExportImages, list?: ListPlacement): Paragraph {
  const heading =
    node.type === 'heading' && typeof node.attrs?.level === 'number'
      ? headings[node.attrs.level - 1]
      : undefined;
  return new Paragraph({
    ...list?.paragraph,
    children: node.type === 'codeBlock' ? codeLines(node) : inline(node, images),
    ...(heading === undefined ? {} : { heading }),
  });
}

function blocks(
  node: JSONContent,
  content: DocxContent,
  list?: ListPlacement,
): (Paragraph | Table)[] {
  if (node.type === 'chart') return chartTable(node, content.slots.get(chartSlot(node)) ?? []);
  if (node.type === 'table') return [tableBlock(node, content)];
  if (node.type === 'bulletList' || node.type === 'orderedList')
    // Word has nine list levels.
    return listBlocks(node, content, list === undefined ? 0 : Math.min(list.level + 1, 8));
  if (node.type === 'doc' || node.type === 'blockquote')
    return (node.content ?? []).flatMap((child) => blocks(child, content, list));
  return [textBlock(node, content.images, list)];
}

export function exportDocx(
  document: JSONContent,
  slots: ReadonlyMap<string, readonly LiveSlotRow[]>,
  images: ExportImages,
): Promise<Buffer> {
  checkTableBudget(document, slots);
  const content: DocxContent = { slots, images, numberings: [] };
  const children = blocks(document, content);
  return Packer.toBuffer(
    new Document({ numbering: { config: content.numberings }, sections: [{ children }] }),
  );
}
