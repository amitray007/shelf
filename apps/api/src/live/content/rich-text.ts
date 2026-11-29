import { liveDocField, liveDocSchema } from '@shelf/core/live/doc';
import { type JSONContent, liveSlidesField, liveSlidesSchema } from '@shelf/core/live/slides';
import * as Y from 'yjs';

import { invalidLiveTree, liveTreeBudget } from './tree.js';

export const docSchema = liveDocSchema();
export const slidesSchema = liveSlidesSchema();

type RichTextKind = 'doc' | 'slides';

export function projectRichText(
  document: Y.Doc,
  kind: RichTextKind,
  budget = liveTreeBudget(),
): JSONContent {
  const fragment = document.getXmlFragment(kind === 'slides' ? liveSlidesField : liveDocField);

  function project(node: unknown, depth: number): JSONContent[] {
    budget.visit(depth);
    if (node instanceof Y.XmlText) {
      return node
        .toDelta()
        .map(
          ({ insert, attributes }: { insert: unknown; attributes?: Record<string, unknown> }) => {
            budget.visit(depth);
            if (typeof insert !== 'string') return invalidLiveTree();
            if (attributes === undefined) return { type: 'text', text: insert };
            budget.json(attributes, depth + 1);
            return {
              type: 'text',
              text: insert,
              marks: Object.entries(attributes).map(([name, attrs]) => ({
                // y-tiptap suffixes overlapping marks with an attribute hash.
                type: name.replace(/--[a-zA-Z0-9+/=]{8}$/u, ''),
                attrs: attrs as JSONContent['attrs'],
              })),
            };
          },
        );
    }
    if (!(node instanceof Y.XmlElement)) return invalidLiveTree();
    const attrs = node.getAttributes();
    budget.json(attrs, depth + 1);
    const content = node.toArray().flatMap((child) => project(child, depth + 1));
    return [
      {
        type: node.nodeName,
        ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
        ...(content.length > 0 ? { content } : {}),
      },
    ];
  }

  return { type: 'doc', content: fragment.toArray().flatMap((node) => project(node, 1)) };
}

export function readRichText(
  document: Y.Doc,
  kind: RichTextKind,
  budget?: ReturnType<typeof liveTreeBudget>,
) {
  const content = projectRichText(document, kind, budget);
  try {
    const node = (kind === 'slides' ? slidesSchema : docSchema).nodeFromJSON(content);
    // An empty Yjs fragment is valid before the first editor initializes it.
    if (node.childCount > 0) node.check();
    return node;
  } catch {
    return invalidLiveTree();
  }
}
