import { validateSlotChart } from '../slides/chart.js';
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
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

const reservedIds = new Set(Object.getOwnPropertyNames(Object.prototype));
export function validTileId(id: string): boolean {
  return id.length > 0 && id.length <= 128 && !reservedIds.has(id);
}

export function dataTileSlot(tile: unknown): string | undefined {
  const slot = record(tile) ? tile.slot : undefined;
  return typeof slot === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(slot)
    ? slot
    : undefined;
}

export function dataTileProblem(tile: unknown, fields?: ReadonlySet<string>): string | undefined {
  if (
    !record(tile) ||
    typeof tile.title !== 'string' ||
    tile.title.trim().length === 0 ||
    tile.title.length > 160 ||
    dataTileSlot(tile) === undefined
  )
    return 'Enter a title and a declared slot name.';
  const base = new Set(['type', 'title', 'slot']);
  const only = (...keys: string[]) =>
    Object.keys(tile).every((key) => base.has(key) || keys.includes(key));
  switch (tile.type) {
    case 'chart':
      if (!only('spec') || !record(tile.spec)) return 'Enter a Vega-Lite specification.';
      if (!validateSlotChart(tile.spec, fields))
        return 'Use a supported chart mark and encode declared top-level slot fields.';
      return;
    case 'kpi':
      if (
        only('field', 'aggregate') &&
        typeof tile.field === 'string' &&
        (tile.aggregate === 'count' ||
          ((tile.aggregate === 'latest' || tile.aggregate === 'sum') &&
            (fields === undefined || fields.has(tile.field))))
      )
        return;
      return 'Select a declared field and a KPI calculation.';
    case 'table':
      if (
        only('columns') &&
        Array.isArray(tile.columns) &&
        tile.columns.length > 0 &&
        new Set(tile.columns).size === tile.columns.length &&
        tile.columns.every(
          (field) => typeof field === 'string' && (fields === undefined || fields.has(field)),
        )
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
