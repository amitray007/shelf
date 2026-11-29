import { Node } from '@tiptap/core';

export const SlotChartNode = Node.create({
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
