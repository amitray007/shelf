import {
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
} from 'docx';
import { LiveSlotNameSchema, type LiveSlotRow } from '@shelf/contracts';
import { Type } from 'typebox';
import { Value } from 'typebox/value';

import { failure } from '../output.js';

interface DocNode {
  type: string;
  content?: DocNode[];
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: { type: string }[];
}

const MAX_DOCX_SLOT_BYTES = 32 * 1024 * 1024;
const MAX_DOCX_TABLE_CELLS = 100_000;
const MAX_DOCX_CHART_TEXT_BYTES = 32 * 1024 * 1024;

const DocNodeSchema = Type.Cyclic(
  {
    Node: Type.Object({
      type: Type.String(),
      content: Type.Optional(Type.Array(Type.Ref('Node'))),
      text: Type.Optional(Type.String()),
      attrs: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      marks: Type.Optional(Type.Array(Type.Object({ type: Type.String() }))),
    }),
  },
  'Node',
);

const headings = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
];

function inline(node: DocNode): TextRun[] {
  if (node.type === 'hardBreak') return [new TextRun({ break: 1 })];
  const text =
    node.text ??
    (node.type === 'image' && typeof node.attrs?.alt === 'string' ? node.attrs.alt : undefined);
  if (text === undefined) return (node.content ?? []).flatMap(inline);
  const marks = new Set(node.marks?.map((mark) => mark.type));
  return [
    new TextRun({
      text,
      bold: marks.has('bold'),
      italics: marks.has('italic'),
      strike: marks.has('strike'),
      ...(marks.has('code') ? { font: 'Courier New' } : {}),
      ...(marks.has('underline') ? { underline: {} } : {}),
    }),
  ];
}

function chartNodes(node: DocNode): DocNode[] {
  return node.type === 'chart' ? [node] : (node.content ?? []).flatMap(chartNodes);
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function chartSlot(node: DocNode): string {
  const slot = node.attrs?.slot;
  if (!Value.Check(LiveSlotNameSchema, slot))
    throw failure('INVALID_REQUEST', 'A document chart has an invalid slot name.');
  return slot;
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function chartFields(node: DocNode): string[] {
  const spec = record(node.attrs?.spec);
  const fields = [
    ...new Set(
      Object.values(record(spec?.encoding) ?? {})
        .flat()
        .map((encoding) => record(encoding)?.field)
        .filter((field): field is string => typeof field === 'string'),
    ),
  ];
  if (fields.length === 0)
    throw failure('INVALID_REQUEST', 'A document chart has no encoded fields.');
  return fields;
}

function chartValue(row: LiveSlotRow, field: string): string {
  return cellText(Object.hasOwn(row, field) ? row[field] : undefined);
}

function chartTable(node: DocNode, rows: readonly LiveSlotRow[]): (Paragraph | Table)[] {
  const spec = record(node.attrs?.spec);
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

function checkTableBudget(document: DocNode, slots: ReadonlyMap<string, readonly LiveSlotRow[]>) {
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
            if (chartBytes < 0)
              throw failure('LIVE_STATE_TOO_LARGE', 'DOCX chart text exceeds 32 MiB.');
          }
        }
        if (chartBytes < 0)
          throw failure('LIVE_STATE_TOO_LARGE', 'DOCX chart text exceeds 32 MiB.');
      }
    }
    if (cells < 0) throw failure('LIVE_STATE_TOO_LARGE', 'DOCX tables exceed 100,000 cells.');
  }
}

function blocks(
  node: DocNode,
  slots: ReadonlyMap<string, readonly LiveSlotRow[]>,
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
                    children: (cell.content ?? []).flatMap((child) => blocks(child, slots)),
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
            ? [new TextRun(`${start + index}. `), ...inline(item)]
            : inline(item),
        ...(node.type === 'bulletList' ? { bullet: { level: 0 } } : {}),
      }),
      ...chartNodes(item).flatMap((chart) => blocks(chart, slots)),
    ]);
  }
  if (node.type === 'doc' || node.type === 'blockquote')
    return content.flatMap((child) => blocks(child, slots));
  const heading =
    node.type === 'heading' && typeof node.attrs?.level === 'number'
      ? headings[node.attrs.level - 1]
      : undefined;
  return [new Paragraph({ children: inline(node), ...(heading === undefined ? {} : { heading }) })];
}

export async function exportDocx(
  content: unknown,
  readSlot: (name: string) => Promise<readonly LiveSlotRow[]>,
): Promise<Buffer> {
  if (!Value.Check(DocNodeSchema, content) || (content as DocNode).type !== 'doc')
    throw failure('INVALID_REQUEST', 'DOCX export requires a document.');
  const document = content as DocNode;
  const slots = new Map<string, readonly LiveSlotRow[]>();
  let remaining = MAX_DOCX_SLOT_BYTES;
  for (const name of new Set(chartNodes(document).map(chartSlot))) {
    const rows = await readSlot(name);
    remaining -= Buffer.byteLength(JSON.stringify(rows));
    if (remaining < 0)
      throw failure('LIVE_STATE_TOO_LARGE', 'DOCX export slot data exceeds 32 MiB.');
    slots.set(name, rows);
  }
  checkTableBudget(document, slots);
  return Packer.toBuffer(new Document({ sections: [{ children: blocks(document, slots) }] }));
}
