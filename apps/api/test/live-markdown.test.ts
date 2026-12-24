import { liveDocField } from '@shelf/core/live/doc';
import { type JSONContent, renderSlidesMarkdown } from '@shelf/core/live/slides';
import { prosemirrorToYDoc } from '@tiptap/y-tiptap';
import { expect, it } from 'vitest';
import * as Y from 'yjs';

import { docSchema, readDocContent } from '../src/live/content/doc.js';
import { importMarkdown } from '../src/live/content/markdown.js';
import { projectRichText } from '../src/live/content/rich-text.js';

function withoutDefaults(node: JSONContent): JSONContent {
  const attrs = Object.entries(node.attrs ?? {}).filter(
    ([name, value]) => value !== null && !['id', 'slideId', 'target', 'rel'].includes(name),
  );
  return {
    type: node.type,
    ...(node.text === undefined ? {} : { text: node.text }),
    ...(attrs.length > 0 ? { attrs: Object.fromEntries(attrs) } : {}),
    ...(node.content?.length ? { content: node.content.map(withoutDefaults) } : {}),
  };
}

function imported(type: 'doc' | 'slides', markdown: string) {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, importMarkdown(type, markdown));
    return projectRichText(doc, type);
  } finally {
    doc.destroy();
  }
}

const blocks = (type: 'doc' | 'slides', markdown: string) =>
  withoutDefaults(imported(type, markdown)).content;

function exported(content: JSONContent[]) {
  const doc = prosemirrorToYDoc(docSchema.nodeFromJSON({ type: 'doc', content }), liveDocField);
  try {
    return String(readDocContent(doc, 'markdown').content);
  } finally {
    doc.destroy();
  }
}

const text = (value: string): JSONContent => ({ type: 'text', text: value });
const paragraph = (value?: string): JSONContent => ({
  type: 'paragraph',
  ...(value === undefined ? {} : { content: [text(value)] }),
});
const code = (value: string): JSONContent => ({ type: 'codeBlock', content: [text(value)] });
const image = { type: 'image', attrs: { src: 'p.png', alt: 'pic' } };
const list = (type: string, ...items: JSONContent[][]): JSONContent => ({
  type,
  ...(type === 'orderedList' ? { attrs: { start: 1 } } : {}),
  content: items.map((content) => ({ type: 'listItem', content })),
});

it('imports task items as list items that keep their marker', () => {
  expect(blocks('doc', '- [ ] todo\n- [x] done\n  1. [ ] sub\n- plain')).toEqual([
    list(
      'bulletList',
      [paragraph('[ ] todo')],
      [paragraph('[x] done'), list('orderedList', [paragraph('[ ] sub')])],
      [paragraph('plain')],
    ),
  ]);
  expect(blocks('doc', '- [ ] a\n\n- [x] b')).toEqual([
    list('bulletList', [paragraph('[ ] a')], [paragraph('[x] b')]),
  ]);
});

it('imports an inline image as a block beside its text', () => {
  expect(blocks('doc', 'a ![pic](p.png) b\n\n- ![pic](p.png)')).toEqual([
    paragraph('a'),
    image,
    paragraph('b'),
    list('bulletList', [paragraph(), image]),
  ]);
});

it('imports slides without blank paragraphs around separators', () => {
  const slides = blocks('slides', 'One\n\n---\n\n    code\n\n---\n\n\nThree\n\n');
  expect(slides?.map((slide) => slide.content)).toEqual([
    [paragraph('One')],
    [code('code')],
    [paragraph('Three')],
  ]);
});

it.each([
  ['a <b>bold</b>', '<b>'],
  ['[![pic](p.png)](https://example.test)', '[![pic](p.png)](https://example.test)'],
  ['[x](javascript:alert)', '[x](javascript:alert)'],
])('names the content that cannot import: %s', (markdown, named) => {
  expect(() => importMarkdown('doc', markdown)).toThrow(named);
});

it('imports exported Markdown as the same document', () => {
  const content = [
    ...['---', '# hash', '- dash', '1. one', '    indented', 'a_b & [x] <br>'].map(paragraph),
    paragraph(),
    {
      type: 'paragraph',
      content: [text('a'), { type: 'hardBreak' }, { type: 'hardBreak' }, text('b')],
    },
    {
      type: 'heading',
      attrs: { level: 2 },
      content: [text('a'), { type: 'hardBreak' }, text('b #')],
    },
    code('```js\n1. x\n```'),
    { type: 'horizontalRule' },
    list('orderedList', [paragraph('a'), code('1. x\n\n  y')], [paragraph('b')]),
    list('bulletList', [paragraph(), image], [paragraph('- c')]),
    { type: 'image', attrs: { src: '/a b(1).png', alt: 'a]b', title: 'say "hi"' } },
  ];
  expect(blocks('doc', exported(content))).toEqual(content);
});

it('imports exported slides as the same deck', () => {
  const slide = (...content: JSONContent[]) => ({
    type: 'slide',
    attrs: { layout: 'title-and-body' },
    content,
  });
  const content = [
    slide(paragraph('a'), { type: 'horizontalRule' }, paragraph('---')),
    slide(paragraph()),
    slide(paragraph(), paragraph('b'), paragraph()),
  ];
  expect(blocks('slides', renderSlidesMarkdown({ type: 'doc', content }))).toEqual(content);
});

const longLine = `a${' '.repeat(64_000)}b`;

function elapsed(run: () => unknown) {
  const started = performance.now();
  run();
  return performance.now() - started;
}

it('imports a long run of spaces in linear time', () => {
  expect(elapsed(() => importMarkdown('slides', longLine))).toBeLessThan(2_000);
});

it('exports a long run of spaces in linear time', () => {
  const heading = { type: 'heading', attrs: { level: 1 }, content: [text(longLine)] };
  expect(elapsed(() => exported([paragraph(longLine), heading]))).toBeLessThan(2_000);
});
