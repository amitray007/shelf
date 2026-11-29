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

function blocks(node: DocNode): (Paragraph | Table)[] {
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
                    children: (cell.content ?? []).flatMap(blocks),
                  }),
              ),
            }),
        ),
      }),
    ];
  }
  if (node.type === 'bulletList' || node.type === 'orderedList') {
    const start = typeof node.attrs?.start === 'number' ? node.attrs.start : 1;
    return content.map(
      (item, index) =>
        new Paragraph({
          children:
            node.type === 'orderedList'
              ? [new TextRun(`${start + index}. `), ...inline(item)]
              : inline(item),
          ...(node.type === 'bulletList' ? { bullet: { level: 0 } } : {}),
        }),
    );
  }
  if (node.type === 'doc' || node.type === 'blockquote') return content.flatMap(blocks);
  const heading =
    node.type === 'heading' && typeof node.attrs?.level === 'number'
      ? headings[node.attrs.level - 1]
      : undefined;
  return [new Paragraph({ children: inline(node), ...(heading === undefined ? {} : { heading }) })];
}

export function exportDocx(content: unknown): Promise<Buffer> {
  if (!Value.Check(DocNodeSchema, content) || (content as DocNode).type !== 'doc')
    throw failure('INVALID_REQUEST', 'DOCX export requires a document.');
  return Packer.toBuffer(new Document({ sections: [{ children: blocks(content as DocNode) }] }));
}
