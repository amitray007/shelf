import { getSchema, type JSONContent, Node, mergeAttributes } from '@tiptap/core';
import type { UniqueID } from '@tiptap/extension-unique-id';

import { liveDocExtensions, MarkdownManager } from '../doc/schema.js';

export const liveSlidesField = 'default';

export const slideLayouts = [
  'title',
  'title-and-body',
  'two-column',
  'image',
  'chart',
  'section',
] as const;
export type SlideLayout = (typeof slideLayouts)[number];

export function isSlideLayout(value: unknown): value is SlideLayout {
  return slideLayouts.some((layout) => layout === value);
}

export const slideIdPattern = /^[a-zA-Z0-9_-]{1,128}$/u;

const Slide = Node.create({
  name: 'slide',
  content: 'block+',
  defining: true,
  isolating: true,
  addAttributes() {
    return {
      slideId: {
        default: null,
        parseHTML: (element) => element.dataset.slideId ?? null,
        renderHTML: ({ slideId }) => ({ 'data-slide-id': slideId }),
      },
      layout: {
        default: 'title-and-body',
        parseHTML: (element) => element.dataset.layout ?? 'title-and-body',
        renderHTML: ({ layout }) => ({ 'data-layout': layout }),
      },
    };
  },
  renderHTML({ HTMLAttributes }) {
    return ['section', mergeAttributes({ class: 'shelf-slide' }, HTMLAttributes), 0];
  },
});

export const SlideChartNode = Node.create({
  name: 'chart',
  group: 'block',
  atom: true,
  addAttributes() {
    return {
      slot: { default: null, rendered: false },
      spec: { default: null, rendered: false },
    };
  },
  renderHTML({ node }) {
    return [
      'figure',
      { class: 'shelf-slide-chart' },
      ['figcaption', {}, `Chart · ${String(node.attrs.slot)}`],
    ];
  },
  renderMarkdown(node) {
    return `[Chart: ${String(node.attrs?.slot)}]`;
  },
});

export function liveSlidesExtensions(
  ids: Partial<typeof UniqueID.options> = {},
  chart = SlideChartNode,
) {
  return [
    ...liveDocExtensions(ids).map((extension) =>
      extension.name === 'starterKit'
        ? extension.configure({ document: false, undoRedo: false })
        : extension,
    ),
    Node.create({ name: 'doc', topNode: true, content: 'slide*' }),
    Slide,
    chart,
  ];
}

export function liveSlidesSchema() {
  return getSchema(liveSlidesExtensions());
}

function markdownManager() {
  return new MarkdownManager({ extensions: [...liveDocExtensions(), SlideChartNode] });
}

export function parseSlideMarkdown(markdown: string): JSONContent[] {
  return markdownManager().parse(markdown).content ?? [];
}

export function renderSlidesMarkdown(deck: JSONContent): string {
  const markdown = markdownManager();
  return (deck.content ?? [])
    .map((slide) => markdown.serialize({ type: 'doc', content: slide.content ?? [] }).trim())
    .join('\n\n---\n\n');
}

export { slideChartSlots, slideRecord, validateSlideChart } from './chart.js';
export type { JSONContent } from '@tiptap/core';
