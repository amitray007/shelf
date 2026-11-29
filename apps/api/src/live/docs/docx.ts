import {
  Document,
  ExternalHyperlink,
  HeadingLevel,
  ImageRun,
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
    if (image === undefined || image.type === 'webp') return [new TextRun(imageLabel(node))];
    const { data, type, width, height } = image;
    const scale = Math.min(1, 560 / width, 640 / height);
    const alt = typeof node.attrs?.alt === 'string' ? node.attrs.alt : '';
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
    text,
    bold: marks.has('bold'),
    italics: marks.has('italic'),
    strike: marks.has('strike'),
    ...(marks.has('code') ? { font: 'Courier New' } : {}),
    ...(marks.has('underline') ? { underline: {} } : {}),
    ...(link === undefined ? {} : { style: 'Hyperlink' }),
  });
  return link === undefined ? [run] : [new ExternalHyperlink({ link, children: [run] })];
}

function chartNodes(node: JSONContent): JSONContent[] {
  return node.type === 'chart' ? [node] : (node.content ?? []).flatMap(chartNodes);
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
      children: values.map((text) => new TableCell({ children: [new Paragraph({ text })] })),
    });
  return [
    new Paragraph({
      text:
        typeof spec?.title === 'string' && spec.title.trim()
          ? spec.title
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

function blocks(
  node: JSONContent,
  slots: ReadonlyMap<string, readonly LiveSlotRow[]>,
  images: ExportImages,
): (Paragraph | Table)[] {
  if (node.type === 'chart') return chartTable(node, slots.get(chartSlot(node)) ?? []);
  const content = node.content ?? [];
  if (node.type === 'table') {
    return [
      new Table({
        rows: content.map(
          (row) =>
            new TableRow({
              children: (row.content ?? []).map(
                (cell) =>
                  new TableCell({
                    children: (cell.content ?? []).flatMap((child) => blocks(child, slots, images)),
                  }),
              ),
            }),
        ),
      }),
    ];
  }
  if (node.type === 'bulletList' || node.type === 'orderedList') {
    const start = typeof node.attrs?.start === 'number' ? node.attrs.start : 1;
    return content.flatMap((item, index) => [
      new Paragraph({
        children:
          node.type === 'orderedList'
            ? [new TextRun(`${start + index}. `), ...inline(item, images)]
            : inline(item, images),
        ...(node.type === 'bulletList' ? { bullet: { level: 0 } } : {}),
      }),
      ...chartNodes(item).flatMap((chart) => blocks(chart, slots, images)),
    ]);
  }
  if (node.type === 'doc' || node.type === 'blockquote')
    return content.flatMap((child) => blocks(child, slots, images));
  const heading =
    node.type === 'heading' && typeof node.attrs?.level === 'number'
      ? headings[node.attrs.level - 1]
      : undefined;
  return [
    new Paragraph({
      children: inline(node, images),
      ...(heading === undefined ? {} : { heading }),
    }),
  ];
}

export function exportDocx(
  document: JSONContent,
  slots: ReadonlyMap<string, readonly LiveSlotRow[]>,
  images: ExportImages,
): Promise<Buffer> {
  checkTableBudget(document, slots);
  return Packer.toBuffer(
    new Document({ sections: [{ children: blocks(document, slots, images) }] }),
  );
}
