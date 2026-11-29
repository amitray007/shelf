import type { TLSocketRoom } from '@tldraw/sync-core';
import {
  createShapeId,
  isBinding,
  isShape,
  type TLGeoShape,
  type TLRecord,
  toRichText,
} from '@tldraw/tlschema';
import { getIndexAbove } from '@tldraw/utils';
import { boardSchema } from './rooms.ts';

interface Geometry {
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
  geo: 'rectangle' | 'ellipse';
}

export type Edit =
  | ({ op: 'create'; id: string } & Geometry)
  | ({ op: 'update'; id: string } & Partial<Geometry>)
  | { op: 'delete'; id: string };

const geometry = {
  x: { type: 'number', minimum: -1_000_000, maximum: 1_000_000 },
  y: { type: 'number', minimum: -1_000_000, maximum: 1_000_000 },
  w: { type: 'number', minimum: 1, maximum: 100_000 },
  h: { type: 'number', minimum: 1, maximum: 100_000 },
  label: { type: 'string', maxLength: 200 },
  geo: { enum: ['rectangle', 'ellipse'] },
};

export const editBodySchema = {
  type: 'object',
  required: ['op', 'id'],
  additionalProperties: false,
  properties: {
    op: { enum: ['create', 'update', 'delete'] },
    id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
    ...geometry,
  },
  oneOf: [
    { properties: { op: { const: 'create' } }, required: Object.keys(geometry) },
    { properties: { op: { enum: ['update', 'delete'] } } },
  ],
};

class EditConflict extends Error {
  readonly statusCode = 409;
}

export function applyEdit(room: TLSocketRoom<TLRecord>, edit: Edit) {
  const id = createShapeId(edit.id);

  return room.storage.transaction((tx) => {
    const existing = tx.get(id);
    if (edit.op === 'create') {
      if (existing) throw new EditConflict('Shape already exists');

      const records = [...tx.values()];
      const page = records.find((record) => record.typeName === 'page');
      if (!page) throw new EditConflict('Board has no page');

      const last = records
        .filter(isShape)
        .filter((shape) => shape.parentId === page.id)
        .reduce<TLGeoShape['index'] | undefined>(
          (max, shape) => (max === undefined || shape.index > max ? shape.index : max),
          undefined,
        );
      const shape: TLGeoShape = {
        typeName: 'shape',
        type: 'geo',
        id,
        parentId: page.id,
        index: getIndexAbove(last),
        x: edit.x,
        y: edit.y,
        opacity: 1,
        rotation: 0,
        isLocked: false,
        meta: {},
        props: {
          geo: edit.geo,
          richText: toRichText(edit.label),
          w: edit.w,
          h: edit.h,
          color: 'blue',
          labelColor: 'black',
          fill: 'none',
          dash: 'solid',
          size: 'm',
          font: 'draw',
          align: 'middle',
          verticalAlign: 'middle',
          url: '',
          growY: 0,
          scale: 1,
          flipX: false,
          flipY: false,
        },
      };
      tx.set(id, boardSchema.types.shape.validate(shape));
      return;
    }

    if (!isShape(existing) || existing.type !== 'geo') {
      throw new EditConflict('Expected an existing geometric shape');
    }
    if (edit.op === 'delete') {
      for (const record of tx.values()) {
        if (isBinding(record) && (record.fromId === id || record.toId === id)) {
          tx.delete(record.id);
        }
      }
      tx.delete(id);
      return;
    }

    const shape: TLGeoShape = {
      ...existing,
      x: edit.x ?? existing.x,
      y: edit.y ?? existing.y,
      props: {
        ...existing.props,
        w: edit.w ?? existing.props.w,
        h: edit.h ?? existing.props.h,
        geo: edit.geo ?? existing.props.geo,
        richText: edit.label === undefined ? existing.props.richText : toRichText(edit.label),
      },
    };
    tx.set(id, boardSchema.types.shape.validate(shape, existing));
  }).documentClock;
}
