import { createHash } from 'node:crypto';
import type { LiveSlidesOperation } from '@shelf/contracts';
import { ShelfCoreError } from '@shelf/core';
import {
  isSlideLayout,
  type JSONContent,
  liveSlidesField,
  liveSlidesSchema,
  parseSlideMarkdown,
  slideIdPattern,
  type SlideLayout,
  slideRecord,
  validateSlideChart,
} from '@shelf/core/live/slides';
import type { YjsAgentStep } from '@shelf/core/live/yjs';
import * as Y from 'yjs';

import type { YjsAgentSessionInput } from '../engines/yjs/agent.js';

const emptyBlocks: JSONContent[] = [{ type: 'paragraph' }];

type SlotFields = (slot: string) => ReadonlySet<string> | undefined;

function invalid(message: string): never {
  throw new ShelfCoreError('INVALID_REQUEST', message, { retryable: false });
}

function blocks(value: unknown): JSONContent[] {
  const input = typeof value === 'string' ? parseSlideMarkdown(value) : value;
  if (!Array.isArray(input)) return invalid('Supply slide content as Markdown or block JSON.');
  const schema = liveSlidesSchema();
  try {
    const slide = schema.nodeFromJSON({
      type: 'slide',
      content: input.length ? input : emptyBlocks,
    });
    slide.check();
    return (slide.toJSON() as JSONContent).content ?? emptyBlocks;
  } catch {
    return invalid('The slide contains invalid blocks.');
  }
}

interface SlideEdit {
  kind: 'addSlide' | 'updateSlide';
  id: string;
  after: string | null;
  layout: SlideLayout | undefined;
  content: JSONContent[] | undefined;
}
type SlideOperation =
  | SlideEdit
  | { kind: 'deleteSlide'; id: string }
  | { kind: 'moveSlide'; id: string; after: string | null };

function parseOperation(input: LiveSlidesOperation): SlideOperation {
  const { op: kind, slideId: id } = input;
  if (!slideIdPattern.test(id)) return invalid('Supply a valid slide ID.');
  if (kind === 'deleteSlide') return { kind, id };
  const after = 'afterSlideId' in input ? input.afterSlideId : null;
  if (after !== null && (!slideIdPattern.test(after) || after === id))
    return invalid('Supply a different slide ID to place this slide after.');
  if (kind === 'moveSlide') return { kind, id, after };
  const { layout, content: rawContent } = input.slide;
  if (layout !== undefined && !isSlideLayout(layout)) return invalid('Unknown slide layout.');
  const content = rawContent === undefined ? undefined : blocks(rawContent);
  if (kind === 'updateSlide' && layout === undefined && content === undefined)
    return invalid('Supply a layout or content to update.');
  return { kind, id, after, layout, content };
}

function validateCharts(nodes: readonly JSONContent[], slotFields: SlotFields) {
  for (const node of nodes) {
    if (node.type === 'chart') {
      const slot: unknown = node.attrs?.slot;
      const fields = typeof slot === 'string' ? slotFields(slot) : undefined;
      if (!fields || !validateSlideChart(node.attrs?.spec, fields))
        invalid('A chart must use fields from its declared data slot.');
    }
    if (node.content) validateCharts(node.content, slotFields);
  }
}

function toYjs(node: JSONContent): Y.XmlElement | Y.XmlText {
  if (node.type === 'text') {
    const text = new Y.XmlText();
    const marks = Object.fromEntries(
      (node.marks ?? []).map((mark) => [mark.type, mark.attrs ?? {}]),
    );
    text.insert(0, node.text ?? '', marks);
    return text;
  }
  const element = new Y.XmlElement(node.type);
  for (const [name, value] of Object.entries(node.attrs ?? {})) {
    if (value !== null) element.setAttribute(name, value as string);
  }
  element.insert(0, (node.content ?? []).map(toYjs));
  return element;
}

function deck(document: Y.Doc) {
  return document.getXmlFragment(liveSlidesField);
}

function slides(document: Y.Doc) {
  return deck(document).toArray();
}

function slideId(node: unknown): unknown {
  return node instanceof Y.XmlElement ? node.getAttribute('slideId') : undefined;
}

function target(document: Y.Doc, id: string) {
  return slides(document).find((node) => slideId(node) === id) as Y.XmlElement | undefined;
}

function position(document: Y.Doc, after: string | null): number {
  if (after === null) return 0;
  const index = slides(document).findIndex((node) => slideId(node) === after);
  return index === -1 ? -1 : index + 1;
}

function cursor(node: Y.XmlElement | Y.XmlFragment | undefined) {
  const text = node?.get(0);
  if (text instanceof Y.XmlElement) return cursor(text);
  if (!node) return undefined;
  const anchor = Y.createRelativePositionFromTypeIndex(text instanceof Y.XmlText ? text : node, 0);
  return { anchor, head: anchor };
}

function replaceBlocks(slide: Y.XmlElement, content: JSONContent[]) {
  slide.delete(0, slide.length);
  slide.insert(0, content.map(toYjs));
}

function insertSlide(document: Y.Doc, operation: SlideEdit) {
  const element = toYjs({
    type: 'slide',
    attrs: { slideId: operation.id, layout: operation.layout ?? 'title-and-body' },
    content: operation.content ?? emptyBlocks,
  });
  deck(document).insert(position(document, operation.after), [element]);
}

function expected(document: Y.Doc, operation: SlideOperation): string {
  const slide = target(document, operation.id);
  return createHash('sha256')
    .update(JSON.stringify(slide ? [slide.getAttributes(), slide.toString()] : null, sortKeys))
    .digest('hex');
}

function canApply(document: Y.Doc, operation: SlideOperation): boolean {
  const exists = target(document, operation.id) !== undefined;
  if (operation.kind === 'addSlide') return !exists && position(document, operation.after) >= 0;
  return exists && (operation.kind !== 'moveSlide' || position(document, operation.after) >= 0);
}

function applySlideOperation(document: Y.Doc, operation: SlideOperation) {
  if (operation.kind === 'addSlide') {
    insertSlide(document, operation);
    return;
  }
  const slide = target(document, operation.id);
  if (!slide) return;
  if (operation.kind === 'updateSlide') {
    if (operation.layout !== undefined) slide.setAttribute('layout', operation.layout);
    if (operation.content !== undefined) replaceBlocks(slide, operation.content);
    return;
  }
  const fragment = deck(document);
  const copy = operation.kind === 'moveSlide' ? slide.clone() : undefined;
  fragment.delete(slides(document).indexOf(slide), 1);
  if (operation.kind === 'moveSlide' && copy)
    fragment.insert(position(document, operation.after), [copy]);
}

function sortKeys(_key: string, value: unknown): unknown {
  const object = slideRecord(value);
  return (
    (object &&
      Object.fromEntries(
        Object.keys(object)
          .sort()
          .map((key) => [key, object[key]]),
      )) ||
    value
  );
}

export function prepareSlidesOperations(
  operations: readonly LiveSlidesOperation[],
  status: YjsAgentSessionInput['status'] | undefined,
) {
  const parsed = operations.map(parseOperation);
  const requestHash = createHash('sha256')
    .update(JSON.stringify({ operations, status }, sortKeys))
    .digest('hex');
  return {
    requestHash,
    plan(document: Y.Doc, slotFields: SlotFields) {
      return parsed.map((operation) => {
        if ('content' in operation && operation.content)
          validateCharts(operation.content, slotFields);
        if (!canApply(document, operation))
          return invalid('A slide ID or its destination is unavailable.');
        const hash = expected(document, operation);
        applySlideOperation(document, operation);
        return hash;
      });
    },
    steps(plan: readonly string[]): YjsAgentStep[] {
      return parsed.map((operation, index) => ({
        cursor(document) {
          return operation.kind === 'addSlide'
            ? cursor(target(document, operation.after ?? '') ?? deck(document))
            : cursor(target(document, operation.id));
        },
        matches(document) {
          return canApply(document, operation) && expected(document, operation) === plan[index];
        },
        apply(document) {
          applySlideOperation(document, operation);
        },
      }));
    },
  };
}
