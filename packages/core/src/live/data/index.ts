import type { LiveDataOperation } from '@shelf/contracts';
import type { Doc } from 'yjs';

interface TileBase {
  title: string;
  slot: string;
}

export type DataTile = TileBase &
  (
    | { type: 'chart'; spec: Record<string, unknown> }
    | { type: 'kpi'; field: string; aggregate: 'latest' | 'sum' | 'count' }
    | { type: 'table'; columns: string[] }
    | { type: 'text'; text: string }
  );

export interface DataPosition {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const dataColumns = 12;

export function dataMaps(doc: Doc) {
  return {
    tiles: doc.getMap<DataTile>('tiles'),
    layout: doc.getMap<DataPosition>('layout'),
  };
}

export function readDataDashboard(doc: Doc) {
  const { tiles, layout } = dataMaps(doc);
  return { tiles: Object.fromEntries(tiles), layout: Object.fromEntries(layout) };
}

export function slotFields(schema: Record<string, unknown>): Set<string> {
  return new Set(Object.keys(record(schema.properties) ? schema.properties : {}));
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const reservedIds = new Set(Object.getOwnPropertyNames(Object.prototype));
export function validTileId(id: string): boolean {
  return id.length > 0 && id.length <= 128 && !reservedIds.has(id);
}

const unsafeSpecKeys = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'data',
  'datasets',
  'url',
  'href',
  'expr',
  'calculate',
  'transform',
  'lookup',
  'signal',
  'params',
  'repeat',
  'image',
  'usermeta',
]);

function chartProblem(
  value: unknown,
  fields: ReadonlySet<string>,
  depth: number,
): string | undefined {
  if (depth > 32) return 'The chart specification is nested too deeply.';
  if (Array.isArray(value)) {
    for (const child of value) {
      const error = chartProblem(child, fields, depth + 1);
      if (error !== undefined) return error;
    }
  } else if (record(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (unsafeSpecKeys.has(key)) return `Chart specifications cannot use ${key}.`;
      if (
        key === 'field' &&
        (typeof child !== 'string' || !fields.has(child) || /[.[\]\\]/u.test(child))
      ) {
        return 'Chart fields must match declared top-level slot fields.';
      }
      if (key === 'type' && child === 'image') return 'Image marks are unavailable.';
      if (key === 'mark' && child === 'image') return 'Image marks are unavailable.';
      const error = chartProblem(child, fields, depth + 1);
      if (error !== undefined) return error;
    }
  }
}

export function dataTileProblem(tile: unknown, fields: ReadonlySet<string>): string | undefined {
  if (
    !record(tile) ||
    typeof tile.title !== 'string' ||
    tile.title.trim().length === 0 ||
    tile.title.length > 160 ||
    typeof tile.slot !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(tile.slot)
  )
    return 'Enter a title and a declared slot name.';
  const base = new Set(['type', 'title', 'slot']);
  const only = (...keys: string[]) =>
    Object.keys(tile).every((key) => base.has(key) || keys.includes(key));
  switch (tile.type) {
    case 'chart':
      if (!only('spec') || !record(tile.spec)) return 'Enter a Vega-Lite specification.';
      return chartProblem(tile.spec, fields, 0);
    case 'kpi':
      if (
        only('field', 'aggregate') &&
        typeof tile.field === 'string' &&
        (tile.aggregate === 'count' ||
          ((tile.aggregate === 'latest' || tile.aggregate === 'sum') && fields.has(tile.field)))
      )
        return;
      return 'Select a declared field and a KPI calculation.';
    case 'table':
      if (
        only('columns') &&
        Array.isArray(tile.columns) &&
        tile.columns.length > 0 &&
        new Set(tile.columns).size === tile.columns.length &&
        tile.columns.every((field) => typeof field === 'string' && fields.has(field))
      )
        return;
      return 'Select one or more declared slot columns.';
    case 'text':
      if (only('text') && typeof tile.text === 'string' && tile.text.length <= 10_000) return;
      return 'Enter at most 10,000 characters of text.';
    default:
      return 'Select a chart, KPI, table, or text tile.';
  }
}

export function validDataPosition(value: unknown): value is DataPosition {
  if (!record(value) || Object.keys(value).length !== 4) return false;
  const { x, y, w, h } = value;
  return (
    typeof x === 'number' &&
    Number.isSafeInteger(x) &&
    x >= 0 &&
    typeof y === 'number' &&
    Number.isSafeInteger(y) &&
    y >= 0 &&
    y <= 100_000 &&
    typeof w === 'number' &&
    Number.isSafeInteger(w) &&
    w >= 1 &&
    x + w <= dataColumns &&
    typeof h === 'number' &&
    Number.isSafeInteger(h) &&
    h >= 1 &&
    h <= 40
  );
}

export function applyDataOperation(doc: Doc, operation: LiveDataOperation): void {
  const { tiles, layout } = dataMaps(doc);
  doc.transact(() => {
    switch (operation.op) {
      case 'upsertTile':
        tiles.set(operation.tileId, operation.tile as unknown as DataTile);
        break;
      case 'deleteTile':
        tiles.delete(operation.tileId);
        layout.delete(operation.tileId);
        break;
      case 'setLayout':
        for (const [id, position] of Object.entries(operation.layout)) {
          if (validDataPosition(position) && tiles.has(id)) layout.set(id, position);
        }
        break;
      default:
        throw new TypeError('Unknown dashboard operation.');
    }
  });
}
