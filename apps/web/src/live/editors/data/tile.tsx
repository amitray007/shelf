import { Table } from '@cloudflare/kumo/components/table';
import type { LiveSlotRow } from '@shelf/contracts';
import { lazy, Suspense, useEffect, useState } from 'react';

import { type DataTile, dataTileProblem } from '@shelf/core/live/data';

import type { SlotState } from './slot-data.js';

const Chart = lazy(() => import('./chart.js'));
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

export function Freshness({ createdAt }: { createdAt: string | null | undefined }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  if (!createdAt) return null;
  const minutes = Math.min(0, -Math.floor((now - Date.parse(createdAt)) / 60_000));
  const age =
    minutes <= -1440
      ? relative.format(Math.ceil(minutes / 1440), 'day')
      : minutes <= -60
        ? relative.format(Math.ceil(minutes / 60), 'hour')
        : relative.format(minutes, 'minute');
  return (
    <time dateTime={createdAt} title={new Date(createdAt).toLocaleString()}>
      {age}
    </time>
  );
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return '—';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function kpi(tile: Extract<DataTile, { type: 'kpi' }>, rows: LiveSlotRow[]) {
  if (tile.aggregate === 'count') return rows.length;
  if (tile.aggregate === 'latest') return rows.at(-1)?.[tile.field];
  const numbers = rows.map((row) => row[tile.field]).filter((value) => typeof value === 'number');
  if (numbers.length === 0) return undefined;
  return numbers.reduce((sum, value) => sum + value, 0);
}

const signedNumber = new Intl.NumberFormat(undefined, { signDisplay: 'exceptZero' });

function Kpi({
  tile,
  slot,
}: {
  tile: Extract<DataTile, { type: 'kpi' }>;
  slot: Extract<SlotState, { state: 'ready' }>;
}) {
  const value = kpi(tile, slot.data.rows);
  const previous = slot.previous && kpi(tile, slot.previous.rows);
  const delta =
    typeof value === 'number' && typeof previous === 'number' ? value - previous : undefined;
  return (
    <>
      <p className="data-kpi">{typeof value === 'number' ? value.toLocaleString() : cell(value)}</p>
      {delta !== undefined && Number.isFinite(delta) && (
        <span className="data-kpi-delta">{signedNumber.format(delta)} vs. previous update</span>
      )}
    </>
  );
}

export function TileBody({
  tile,
  slot,
  sealed,
}: {
  tile: DataTile | undefined;
  slot: SlotState | undefined;
  sealed: boolean;
}) {
  // Sealed rows do not include the declared schema, and may omit optional fields.
  const fields = !sealed && slot?.state === 'ready' ? new Set(slot.data.fields) : undefined;
  const problem = dataTileProblem(tile, fields);
  if (problem !== undefined || tile === undefined)
    return <output>{problem ?? 'The tile is invalid.'}</output>;
  if (slot === undefined) return <output>Loading slot…</output>;
  if (slot.state === 'error') return <output>{slot.message}</output>;
  if (slot.data.version === null) return <output>This slot has no data yet.</output>;
  const { rows } = slot.data;
  switch (tile.type) {
    case 'text':
      return <p className="data-tile-text">{tile.text}</p>;
    case 'kpi':
      return <Kpi tile={tile} slot={slot} />;
    case 'chart':
      return (
        <Suspense fallback={<output>Loading chart…</output>}>
          <Chart spec={tile.spec} rows={rows} />
        </Suspense>
      );
    case 'table':
      return (
        <>
          <Table>
            <Table.Header>
              <Table.Row>
                {tile.columns.map((column) => (
                  <Table.Head key={column}>{column}</Table.Head>
                ))}
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {rows.slice(0, 100).map((row, index) => (
                // Rows have no required identity and are replaced as a version.
                <Table.Row key={`${slot.data.version}-${index}`}>
                  {tile.columns.map((column) => (
                    <Table.Cell key={column}>{cell(row[column])}</Table.Cell>
                  ))}
                </Table.Row>
              ))}
            </Table.Body>
          </Table>
          {rows.length > 100 && <p>Showing 100 of {rows.length.toLocaleString()} rows.</p>}
        </>
      );
    default:
      return <output>The tile is invalid.</output>;
  }
}
