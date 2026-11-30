import {
  LIVE_BOARD_EDIT_LIMIT,
  type LiveBoardOperation,
  LiveBoardOperationSchema,
} from '@shelf/contracts';
import { ShelfCoreError } from '@shelf/core';
import type { TLSyncStorageTransaction } from '@tldraw/sync-core';
import {
  createBindingId,
  createShapeId,
  isBinding,
  isShape,
  toRichText,
  type TLArrowShape,
  type TLBindingId,
  type TLPageId,
  type TLRecord,
  type TLShape,
  type TLShapeId,
} from '@tldraw/tlschema';
import { getIndexAbove } from '@tldraw/utils';
import { T } from '@tldraw/validate';
import { Value } from 'typebox/value';

import { boardShapeDefaults } from './shape-defaults.js';
import { boardSchema } from './snapshot.js';

type Transaction = Pick<TLSyncStorageTransaction<TLRecord>, 'get' | 'set' | 'delete' | 'values'>;
interface ShapeInput {
  shapeId: string;
  shape: Record<string, unknown>;
}

export function boardConflict(message: string): ShelfCoreError {
  return new ShelfCoreError('LIVE_EDIT_CONFLICT', message, {
    retryable: false,
    committedProgress: 0,
  });
}

function invalidShape(field: string, reason: string): ShelfCoreError {
  return new ShelfCoreError('INVALID_REQUEST', 'Invalid tldraw shape payload.', {
    retryable: false,
    details: [{ field: field.slice(0, 128), reason: reason.slice(0, 256) }],
  });
}

function isPropsObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function shapeProps(input: unknown): Record<string, unknown> {
  if (input === undefined) return {};
  if (!isPropsObject(input)) throw invalidShape('props', 'Expected an object.');
  if (!Object.hasOwn(input, 'text')) return input;

  const { text, ...props } = input;
  if (Object.hasOwn(props, 'richText'))
    throw invalidShape('props.text', 'Use either text or richText.');
  if (typeof text !== 'string') throw invalidShape('props.text', 'Expected a string.');
  return { ...props, richText: toRichText(text) };
}

function mergeProps(
  current: Record<string, unknown>,
  changes: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...current,
    ...Object.fromEntries(
      Object.entries(changes).map(([key, value]) => {
        const previous = Object.hasOwn(current, key) ? current[key] : undefined;
        // Rich text is a whole document. Replacing it also clears old document attributes.
        return [
          key,
          key !== 'richText' && isPropsObject(previous) && isPropsObject(value)
            ? mergeProps(previous, value)
            : value,
        ];
      }),
    ),
  };
}

export function validateOperations(operations: readonly LiveBoardOperation[]): void {
  if (
    operations.length === 0 ||
    operations.length > LIVE_BOARD_EDIT_LIMIT ||
    operations.some((op) => !Value.Check(LiveBoardOperationSchema, op))
  ) {
    throw new ShelfCoreError('INVALID_REQUEST', 'Invalid board operations.', { retryable: false });
  }
  let shapes = 0;
  for (const operation of operations) {
    switch (operation.op) {
      case 'connect':
        shapes++;
        break;
      case 'deleteShapes':
        shapes += operation.shapeIds.length;
        break;
      default:
        shapes += operation.shapes.length;
    }
  }
  if (shapes > LIVE_BOARD_EDIT_LIMIT)
    throw new ShelfCoreError(
      'INVALID_REQUEST',
      `A board edit may contain up to ${LIVE_BOARD_EDIT_LIMIT} shape changes.`,
      { retryable: false },
    );
}

export function shapeId(id: string): TLShapeId {
  return createShapeId(id.startsWith('shape:') ? id.slice(6) : id);
}

function requireShape(tx: Transaction, id: TLShapeId): TLShape {
  const shape = tx.get(id);
  if (!isShape(shape)) throw boardConflict('A referenced shape does not exist.');
  return shape;
}

function indexRecord<Key, Id>(index: Map<Key, Set<Id>>, key: Key, id: Id, add: boolean) {
  let ids = index.get(key);
  if (add) {
    if (ids === undefined) {
      ids = new Set();
      index.set(key, ids);
    }
    ids.add(id);
  } else if (ids?.delete(id) && ids.size === 0) {
    index.delete(key);
  }
}

export function createBoardIndex(tx: Pick<Transaction, 'get' | 'values'>) {
  const tails = new Map<TLShape['parentId'], TLShape['index']>();
  const children = new Map<TLShape['parentId'], Set<TLShapeId>>();
  const bindings = new Map<TLShapeId, Set<TLBindingId>>();
  let page: TLPageId | undefined;
  let scanned = false;
  function track(record: TLRecord | undefined, add: boolean) {
    if (isShape(record)) {
      const { parentId, index, id } = record;
      indexRecord(children, parentId, id, add);
      if (add) {
        const tail = tails.get(parentId);
        if (tail === undefined || index > tail) tails.set(parentId, index);
      }
    } else if (isBinding(record)) {
      indexRecord(bindings, record.fromId, record.id, add);
      indexRecord(bindings, record.toId, record.id, add);
    }
  }
  function scan() {
    if (scanned) return;
    scanned = true;
    for (const record of tx.values()) {
      if (record.typeName === 'page') page ??= record.id;
      track(record, true);
    }
  }
  return {
    get page() {
      scan();
      return page;
    },
    replace(id: string, record?: TLRecord) {
      if (!scanned) return;
      track(tx.get(id), false);
      track(record, true);
    },
    children(id: TLShapeId) {
      scan();
      return children.get(id) ?? [];
    },
    bindings(id: TLShapeId) {
      scan();
      return bindings.get(id) ?? [];
    },
    // Keep indexes allocated during this transaction when an earlier sibling moves away.
    nextIndex(parentId: TLShape['parentId'], plannedIndex?: TLShape['index']) {
      scan();
      const tail = tails.get(parentId);
      return plannedIndex !== undefined && (tail === undefined || plannedIndex > tail)
        ? plannedIndex
        : getIndexAbove(tail);
    },
  };
}

function pagePosition(tx: Transaction, shape: TLShape) {
  let { x, y } = shape;
  let parent = tx.get(shape.parentId);
  const visited = new Set<string>([shape.id]);
  while (isShape(parent)) {
    if (visited.has(parent.id)) throw invalidShape('parentId', 'Shape parenting is cyclic.');
    visited.add(parent.id);
    const sin = Math.sin(parent.rotation);
    const cos = Math.cos(parent.rotation);
    [x, y] = [parent.x + x * cos - y * sin, parent.y + x * sin + y * cos];
    parent = tx.get(parent.parentId);
  }
  if (parent?.typeName !== 'page')
    throw invalidShape('parentId', 'Expected a board page or shape.');
  return { x, y, pageId: parent.id };
}

function putShape(tx: Transaction, shape: TLShape): void {
  pagePosition(tx, shape);
  let validated: TLRecord;
  try {
    validated = boardSchema.types.shape.validate(shape);
  } catch (error) {
    if (!(error instanceof T.ValidationError)) throw error;
    const path = error.path[0] === 'shape' ? error.path.slice(1) : error.path;
    const field = path.filter((part) => part !== `(type = ${shape.type})`).join('.');
    throw invalidShape(field || 'shape', error.rawMessage);
  }
  tx.set(shape.id, validated);
}

function createShape(
  tx: Transaction,
  { shapeId: id, shape }: ShapeInput,
  index: ReturnType<typeof createBoardIndex>,
  plannedIndex?: TLShape['index'],
): void {
  const key = shapeId(id);
  if (tx.get(key) !== undefined) throw boardConflict('The shape already exists.');
  const type = shape.type;
  if (typeof type !== 'string' || !Object.hasOwn(boardShapeDefaults, type))
    throw invalidShape('type', 'Expected a supported tldraw shape type.');
  const defaults = boardShapeDefaults[type as keyof typeof boardShapeDefaults];
  const parentId = shape.parentId ?? index.page;
  if (typeof parentId !== 'string') throw invalidShape('parentId', 'Expected a string.');
  putShape(tx, {
    x: 0,
    y: 0,
    rotation: 0,
    opacity: 1,
    isLocked: false,
    meta: {},
    index: index.nextIndex(parentId as TLShape['parentId'], plannedIndex),
    ...shape,
    id: key,
    typeName: 'shape',
    parentId,
    props: { ...structuredClone(defaults), ...shapeProps(shape.props) },
  } as TLShape);
}

function updateShape(
  tx: Transaction,
  { shapeId: id, shape }: ShapeInput,
  index: ReturnType<typeof createBoardIndex>,
  plannedIndex?: TLShape['index'],
): void {
  const existing = requireShape(tx, shapeId(id));
  if (shape.type !== undefined && shape.type !== existing.type)
    throw invalidShape('type', 'A shape update cannot change its type.');
  const parentId = shape.parentId === undefined ? existing.parentId : shape.parentId;
  if (typeof parentId !== 'string') throw invalidShape('parentId', 'Expected a string.');
  const moved = parentId !== existing.parentId;
  putShape(tx, {
    ...existing,
    ...shape,
    id: existing.id,
    typeName: 'shape',
    ...(shape.index === undefined && moved
      ? { index: index.nextIndex(parentId as TLShape['parentId'], plannedIndex) }
      : {}),
    props: mergeProps({ ...existing.props }, shapeProps(shape.props)),
  } as TLShape);
}

function deleteShapes(
  tx: Transaction,
  ids: readonly string[],
  index: ReturnType<typeof createBoardIndex>,
): void {
  const deleted = new Set(ids.map((id) => requireShape(tx, shapeId(id)).id));
  for (const id of deleted) {
    for (const child of index.children(id)) deleted.add(child);
    tx.delete(id);
    for (const binding of index.bindings(id)) tx.delete(binding);
  }
}

function connect(
  tx: Transaction,
  operation: Extract<LiveBoardOperation, { op: 'connect' }>,
  index: ReturnType<typeof createBoardIndex>,
  plannedIndex?: TLShape['index'],
): void {
  const from = requireShape(tx, shapeId(operation.fromShapeId));
  const to = requireShape(tx, shapeId(operation.toShapeId));
  const start = pagePosition(tx, from);
  const end = pagePosition(tx, to);
  if (from.id === to.id || start.pageId !== end.pageId) {
    throw boardConflict('Connector endpoints must be different shapes on the same page.');
  }
  const key = shapeId(operation.connectorId);
  const props = {
    dash: 'solid',
    end: { x: end.x - start.x, y: end.y - start.y },
  } satisfies Partial<TLArrowShape['props']>;
  createShape(
    tx,
    {
      shapeId: key,
      shape: { type: 'arrow', parentId: start.pageId, x: start.x, y: start.y, props },
    },
    index,
    plannedIndex,
  );
  for (const [terminal, target] of [
    ['start', from],
    ['end', to],
  ] as const) {
    const id = createBindingId();
    tx.set(
      id,
      boardSchema.types.binding.validate({
        id,
        typeName: 'binding',
        type: 'arrow',
        fromId: key,
        toId: target.id,
        meta: {},
        props: {
          terminal,
          normalizedAnchor: { x: 0.5, y: 0.5 },
          isExact: false,
          isPrecise: false,
          snap: 'none',
        },
      }),
    );
  }
}

function applyOperations(
  tx: Transaction,
  operations: readonly LiveBoardOperation[],
  index: ReturnType<typeof createBoardIndex>,
  move?: (position: ReturnType<typeof pagePosition>) => void,
  plannedIndex?: TLShape['index'],
): void {
  for (const operation of operations) {
    switch (operation.op) {
      case 'createShapes':
        for (const shape of operation.shapes) createShape(tx, shape, index, plannedIndex);
        break;
      case 'updateShapes':
        for (const shape of operation.shapes) updateShape(tx, shape, index, plannedIndex);
        break;
      case 'deleteShapes':
        if (move !== undefined) {
          for (const id of operation.shapeIds)
            move(pagePosition(tx, requireShape(tx, shapeId(id))));
        }
        deleteShapes(tx, operation.shapeIds, index);
        break;
      case 'connect':
        connect(tx, operation, index, plannedIndex);
        break;
      // no default
    }
  }
}

export function stageOperations(
  tx: Transaction,
  operations: readonly LiveBoardOperation[],
  {
    move,
    index = createBoardIndex(tx),
    plannedIndex,
  }: {
    move?: (position: ReturnType<typeof pagePosition>) => void;
    index?: ReturnType<typeof createBoardIndex>;
    plannedIndex?: TLShape['index'];
  } = {},
): (target: Transaction) => void {
  const mutations: ((target: Transaction) => void)[] = [];
  applyOperations(
    {
      get: tx.get.bind(tx),
      values: tx.values.bind(tx),
      set(id, record) {
        index.replace(id, record);
        tx.set(id, record);
        if (isShape(record)) move?.(pagePosition(tx, record));
        mutations.push((target) => target.set(id, record));
      },
      delete(id) {
        index.replace(id);
        tx.delete(id);
        mutations.push((target) => target.delete(id));
      },
    },
    operations,
    index,
    move,
    plannedIndex,
  );
  return (target) => {
    for (const mutate of mutations) mutate(target);
  };
}
