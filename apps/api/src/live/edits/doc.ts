import { createHash } from 'node:crypto';

import { LIVE_TREE_LIMITS, type LiveDocOperation } from '@shelf/contracts';
import { ShelfCoreError } from '@shelf/core';
import { liveDocField } from '@shelf/core/live/doc';
import type { YjsAgentStep } from '@shelf/core/live/yjs';
import { Slice } from '@tiptap/pm/model';
import { initProseMirrorDoc, updateYFragment } from '@tiptap/y-tiptap';
import * as Y from 'yjs';

import { docSchema, readDoc } from '../content/doc.js';
import { readRichText } from '../content/rich-text.js';
import { liveTreeBudget, liveTreeTooLarge } from '../content/tree.js';

type DocNode = ReturnType<typeof readDoc>;
const repairLimits = { nodes: LIVE_TREE_LIMITS.nodes * 2, depth: LIVE_TREE_LIMITS.depth * 2 };

function repairsDoc(op: LiveDocOperation): boolean {
  return op.op === 'deleteBlock' || op.op === 'replaceBlock';
}

export function readDocForRepair(document: Y.Doc) {
  return readRichText(document, 'doc', liveTreeBudget(repairLimits));
}

export function validateDocRepair(previous: Y.Doc, candidate: Y.Doc): DocNode {
  const limits = ['nodes', 'depth'] as const;
  const after = liveTreeBudget(repairLimits);
  const doc = readRichText(candidate, 'doc', after);
  const to = after.size();
  if (limits.every((limit) => to[limit] <= LIVE_TREE_LIMITS[limit])) return doc;
  const before = liveTreeBudget(repairLimits);
  readRichText(previous, 'doc', before);
  const from = before.size();
  // While oversized, a repair must reduce node count or depth without increasing either.
  if (
    limits.some((limit) => to[limit] > from[limit]) ||
    !limits.some((limit) => to[limit] < from[limit])
  )
    throw liveTreeTooLarge();
  return doc;
}

function invalid(message: string): never {
  throw new ShelfCoreError('INVALID_REQUEST', message, { retryable: false });
}

function find(doc: DocNode, id: string) {
  let result: { node: DocNode; pos: number; parent: DocNode } | undefined;
  doc.descendants((node, pos, parent) => {
    if (node.attrs.id !== id || parent === null) return;
    if (result !== undefined) invalid('The block ID is ambiguous.');
    result = { node, pos, parent };
  });
  return result;
}

function inputBlock(op: Extract<LiveDocOperation, { block: unknown }>) {
  try {
    const node = docSchema.nodeFromJSON({
      ...op.block,
      attrs: { ...(op.block.attrs as object | undefined), id: op.blockId },
    });
    node.check();
    if (!node.isBlock || node.type === docSchema.topNodeType)
      throw new Error('Expected a block node.');
    return node;
  } catch {
    return invalid('The block does not match the document schema.');
  }
}

function textPosition(node: DocNode, search: string) {
  let result: { offset: number; node: DocNode; index: number } | undefined;
  const scan = (child: DocNode, offset: number) => {
    if (!child.isTextblock || result !== undefined) return;
    const parts: string[] = [];
    let position = 0;
    let start = 0;
    for (const part of child.children) {
      if (part.text === undefined) {
        const index = parts.join('').indexOf(search);
        if (index !== -1) {
          result = { offset, node: child, index: start + index };
          return;
        }
        parts.length = 0;
        start = position + part.nodeSize;
      } else {
        parts.push(part.text);
      }
      position += part.nodeSize;
    }
    const index = parts.join('').indexOf(search);
    if (index !== -1) result = { offset, node: child, index: start + index };
  };
  if (node.isTextblock) scan(node, -1);
  else node.descendants(scan);
  return result;
}

function replace(doc: DocNode, from: number, to: number, content: DocNode['content']) {
  return doc.replace(from, to, new Slice(content, 0, 0));
}

function apply(doc: DocNode, op: LiveDocOperation): DocNode {
  const target = find(doc, op.blockId);
  const empty = doc.content.cut(0, 0);
  if (op.op === 'insertBlock') {
    if (target !== undefined) return invalid('The new block ID already exists.');
    const after = op.afterBlockId === null ? undefined : find(doc, op.afterBlockId);
    if (op.afterBlockId !== null && after === undefined)
      return invalid('The preceding block was not found.');
    const pos = after === undefined ? 0 : after.pos + after.node.nodeSize;
    return replace(doc, pos, pos, empty.addToEnd(inputBlock(op)));
  }
  if (target === undefined || !target.node.isBlock) return invalid('The block was not found.');
  const { node, pos } = target;
  if (op.op === 'replaceBlock') {
    return replace(doc, pos, pos + node.nodeSize, empty.addToEnd(inputBlock(op)));
  }
  if (op.op === 'deleteBlock') {
    if (target.parent === doc && doc.childCount === 1) return doc.copy(empty);
    return replace(doc, pos, pos + node.nodeSize, empty);
  }
  const match = textPosition(node, op.search);
  if (match === undefined) return invalid('The block does not contain the search text.');
  const from = pos + match.offset + 2 + match.index;
  const marks = match.node.childAfter(match.index).node?.marks;
  const replacement =
    op.replacement === '' ? empty : empty.addToEnd(docSchema.text(op.replacement, marks));
  return replace(doc, from, from + op.search.length, replacement);
}

function expected(doc: DocNode, op: LiveDocOperation): string {
  const target = find(doc, op.blockId)?.node.toJSON() ?? null;
  const after =
    op.op === 'insertBlock' && op.afterBlockId !== null
      ? (find(doc, op.afterBlockId)?.node.toJSON() ?? null)
      : null;
  return createHash('sha256')
    .update(JSON.stringify([target, after]))
    .digest('hex');
}

export function planDocEdits(document: Y.Doc, operations: readonly LiveDocOperation[]): string[] {
  let doc = operations.every(repairsDoc) ? readDocForRepair(document) : readDoc(document);
  return operations.map((op) => {
    try {
      const hash = expected(doc, op);
      doc = apply(doc, op);
      return hash;
    } catch (error) {
      if (error instanceof ShelfCoreError) throw error;
      return invalid('The operation would violate the document schema.');
    }
  });
}

export function docEditSteps(
  operations: readonly LiveDocOperation[],
  plan: readonly string[],
): YjsAgentStep[] {
  return operations.map((op, index) => ({
    repairsDoc: repairsDoc(op),
    matches(document) {
      try {
        const doc = repairsDoc(op) ? readDocForRepair(document) : readDoc(document);
        if (expected(doc, op) !== plan[index]) return false;
        apply(doc, op);
        return true;
      } catch {
        return false;
      }
    },
    apply(document) {
      const fragment = document.getXmlFragment(liveDocField);
      const { doc, meta } = initProseMirrorDoc(fragment, docSchema);
      updateYFragment(document, fragment, apply(doc, op), meta);
    },
    cursor(document) {
      const id = op.op === 'insertBlock' ? op.afterBlockId : op.blockId;
      if (id === null) return undefined;
      const block = document
        .getXmlFragment(liveDocField)
        .toArray()
        .find((child) => child instanceof Y.XmlElement && child.getAttribute('id') === id);
      if (!(block instanceof Y.XmlElement)) return undefined;
      const anchor = Y.createRelativePositionFromTypeIndex(block, 0);
      return { anchor, head: anchor };
    },
  }));
}
