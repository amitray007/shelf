import type { JSONContent } from '@shelf/core/live/slides';
import { expect, it } from 'vitest';
import { fromBufferPromise } from 'yauzl';

import { exportDocx } from '../src/live/docs/docx.js';
import { exportPptx } from '../src/live/slides/pptx.js';

const forbidden = ['\u0001', '\u000B', '\uFFFE'];
const control = forbidden.join('');

async function parts(file: Buffer) {
  const zip = await fromBufferPromise(file);
  const xml = new Map<string, string>();
  for await (const entry of zip.eachEntry()) {
    if (!entry.fileName.endsWith('.xml')) continue;
    const chunks: Buffer[] = [];
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk as Buffer);
    xml.set(entry.fileName, Buffer.concat(chunks).toString('utf8'));
  }
  return xml;
}

const text = (value: string): JSONContent => ({ type: 'text', text: value });
const paragraph = (value: string): JSONContent => ({ type: 'paragraph', content: [text(value)] });
const item = (value: string, ...blocks: JSONContent[]): JSONContent => ({
  type: 'listItem',
  content: [paragraph(value), ...blocks],
});
const ordered = (start: number, ...content: JSONContent[]): JSONContent => ({
  type: 'orderedList',
  attrs: { start },
  content,
});

const list = ordered(
  4,
  item('Parent', ordered(7, item('ChildA'), item('ChildB')), paragraph('[x] More'), {
    type: 'codeBlock',
    content: [text('one\ntwo')],
  }),
  item(`Next${control}`),
);
const table: JSONContent = {
  type: 'table',
  content: [
    {
      type: 'tableRow',
      content: [{ type: 'tableHeader', content: [paragraph(`Head${control}`)] }],
    },
    { type: 'tableRow', content: [{ type: 'tableCell', content: [paragraph('Cell')] }] },
  ],
};

it('keeps nested lists, list starts, and code lines in DOCX', async () => {
  const xml = await parts(
    await exportDocx(
      { type: 'doc', content: [list, paragraph('Between'), ordered(1, item('Again'))] },
      new Map(),
      new Map(),
    ),
  );
  const body = xml.get('word/document.xml') ?? '';
  const paragraphs = [...body.matchAll(/<w:p>.*?<\/w:p>/gu)].map(([source]) => ({
    text: [...source.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/gu)].map((match) => match[1]),
    level: /<w:ilvl w:val="(\d)"/u.exec(source)?.[1],
    numId: /<w:numId w:val="(\d+)"/u.exec(source)?.[1],
    source,
  }));
  expect(paragraphs.map((entry) => [entry.text.join('|'), entry.level])).toEqual([
    ['Parent', '0'],
    ['ChildA', '1'],
    ['ChildB', '1'],
    ['[x] More', undefined],
    ['one|two', undefined],
    ['Next', '0'],
    ['Between', undefined],
    ['Again', '0'],
  ]);
  expect(paragraphs[4]?.source).toContain('<w:br/>');
  expect(paragraphs[4]?.source).toContain('Courier New');

  const numbering = xml.get('word/numbering.xml') ?? '';
  const startOf = (numId: string | undefined) =>
    new RegExp(`<w:num w:numId="${numId}".*?<w:startOverride w:val="(\\d+)"`, 'u').exec(
      numbering,
    )?.[1];
  const [parent, child, next, again] = [0, 1, 5, 7].map((index) => paragraphs[index]);
  expect([parent, child, again].map((entry) => startOf(entry?.numId))).toEqual(['4', '7', '1']);
  expect(next?.numId).toBe(parent?.numId);
  expect(new Set([parent?.numId, child?.numId, again?.numId]).size).toBe(3);
});

it('writes native tables and list paragraphs to PPTX', async () => {
  const slide = (content: JSONContent): JSONContent => ({ type: 'slide', content: [content] });
  const xml = await parts(
    await exportPptx(
      { type: 'doc', content: [slide(list), slide(table)] },
      new Map(),
      new AbortController().signal,
    ),
  );
  const paragraphs = [
    ...(xml.get('ppt/slides/slide1.xml') ?? '').matchAll(/<a:p>.*?<\/a:p>/gu),
  ].map(([source]) => [
    /<a:t>([^<]*)<\/a:t>/u.exec(source)?.[1],
    Number(/ lvl="(\d)"/u.exec(source)?.[1] ?? 0),
    /startAt="(\d+)"/u.exec(source)?.[1],
  ]);
  expect(paragraphs).toEqual([
    ['Parent', 0, '4'],
    ['ChildA', 1, '7'],
    ['ChildB', 1, '8'],
    ['[x] More', 0, undefined],
    ['one', 0, undefined],
    ['two', 0, undefined],
    ['Next', 0, '5'],
  ]);
  const second = xml.get('ppt/slides/slide2.xml') ?? '';
  expect(second.match(/<a:tr /gu)).toHaveLength(2);
  expect(second).toContain('<a:t>Head</a:t>');
});

it('numbers PPTX lists from 1 and keeps text for a table that wraps past its slide', async () => {
  const cell = paragraph('wide '.repeat(400));
  const wide: JSONContent = {
    type: 'table',
    content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [cell] }] }],
  };
  const xml = await parts(
    await exportPptx(
      {
        type: 'doc',
        content: [ordered(0, item('A'), item('B')), ordered(40_000, item('C')), wide].map(
          (block) => ({ type: 'slide', content: [block] }),
        ),
      },
      new Map(),
      new AbortController().signal,
    ),
  );
  const starts = [1, 2].map((number) =>
    [...(xml.get(`ppt/slides/slide${number}.xml`) ?? '').matchAll(/startAt="(\d+)"/gu)].map(
      (match) => match[1],
    ),
  );
  expect(starts).toEqual([['1', '2'], ['32767']]);
  expect(xml.get('ppt/slides/slide3.xml')).not.toContain('<a:tr ');
});

it('leaves no characters that XML forbids in either format', async () => {
  const content: JSONContent[] = [paragraph(`A${control}B`), table];
  const files = await Promise.all([
    exportDocx({ type: 'doc', content }, new Map(), new Map()),
    exportPptx(
      { type: 'doc', content: [{ type: 'slide', content }] },
      new Map(),
      new AbortController().signal,
    ),
  ]);
  for (const file of files) {
    const xml = [...(await parts(file)).values()].join('');
    expect(xml).toContain('>AB<');
    expect(forbidden.filter((char) => xml.includes(char))).toEqual([]);
  }
});
