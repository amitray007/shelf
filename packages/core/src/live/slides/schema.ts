import { getSchema, type JSONContent, Node, mergeAttributes } from '@tiptap/core';
import type { UniqueID } from '@tiptap/extension-unique-id';

import { liveDocExtensions, type LiveImage, liveMarkdown, trimEndOf } from '../doc/schema.js';
import { SlotChartNode } from '../doc/chart-node.js';

export { SlotChartNode as SlideChartNode } from '../doc/chart-node.js';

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

export function liveSlidesExtensions(
  ids: Partial<typeof UniqueID.options> = {},
  chart = SlotChartNode,
  image?: typeof LiveImage,
) {
  return [
    ...liveDocExtensions(ids, chart, image).map((extension) =>
      extension.name === 'starterKit'
        ? extension.configure({ document: false, undoRedo: false })
        : extension,
    ),
    Node.create({ name: 'doc', topNode: true, content: 'slide*' }),
    Slide,
  ];
}

export function liveSlidesSchema() {
  return getSchema(liveSlidesExtensions());
}

export { parseLiveMarkdown as parseSlideMarkdown } from '../doc/schema.js';

function renderSlideMarkdown(slide: JSONContent): string {
  const markdown = liveMarkdown().serialize({ type: 'doc', content: slide.content ?? [] });
  // Blank lines beside a separator are not content, so edge paragraphs need a marker.
  const led = markdown.replace(/^(?:\n\n)+/u, (blank) => '&nbsp;\n\n'.repeat(blank.length / 2));
  const body = trimEndOf(led, '\n');
  const trailing = '\n\n&nbsp;'.repeat(Math.floor((led.length - body.length) / 2));
  return `${body}${trailing}`.trim() || '&nbsp;';
}

export function renderSlidesMarkdown(deck: JSONContent): string {
  return (deck.content ?? []).map(renderSlideMarkdown).join('\n\n---\n\n');
}

export { slideChartSlots, slideRecord, validateSlideChart } from './chart.js';
export type { JSONContent } from '@tiptap/core';
