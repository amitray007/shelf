import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { dataTileProblem, type DataTile } from '@shelf/core/live/data';
import { type FormEvent, useEffect, useRef, useState } from 'react';

import { isPhone } from '../../../components/sheet/phone.js';

import type { SlotState } from './slot-data.js';

const examples = {
  chart: {
    mark: 'bar',
    encoding: {
      x: { field: 'label', type: 'nominal' },
      y: { field: 'value', type: 'quantitative' },
    },
  },
  kpi: { field: 'value', aggregate: 'latest' },
  table: { columns: ['label', 'value'] },
  text: { text: '' },
};

function settings(tile: DataTile): unknown {
  switch (tile.type) {
    case 'chart':
      return tile.spec;
    case 'kpi':
      return { aggregate: tile.aggregate, field: tile.field };
    case 'table':
      return { columns: tile.columns };
    case 'text':
      return { text: tile.text };
    default:
      throw new TypeError('Unknown dashboard tile.');
  }
}

export function TileForm({
  editable,
  tile,
  slot,
  onSlot,
  onClose,
  onSave,
}: {
  editable: boolean;
  tile: DataTile | undefined;
  slot: SlotState | undefined;
  onSlot(name: string): void;
  onClose(): void;
  onSave(tile: DataTile): void;
}) {
  const [type, setType] = useState<DataTile['type']>(tile?.type ?? 'chart');
  const [title, setTitle] = useState(tile?.title ?? '');
  const [name, setName] = useState(tile?.slot ?? '');
  const [config, setConfig] = useState(
    JSON.stringify(tile ? settings(tile) : examples.chart, null, 2),
  );
  const [error, setError] = useState<string>();
  const form = useRef<HTMLFormElement>(null);
  // The form sits above the tiles, so editing a lower tile would open it off a phone screen.
  useEffect(() => {
    if (isPhone()) form.current?.scrollIntoView({ block: 'start' });
  }, []);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editable) {
      setError('Reconnect to save this tile.');
      return;
    }
    if (slot?.state !== 'ready') {
      setError('Enter a declared slot name and wait for it to load.');
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(config) as unknown;
    } catch {
      setError('Enter valid JSON.');
      return;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      setError('Enter a JSON object.');
      return;
    }
    const next = {
      ...(type === 'chart' ? { spec: value } : value),
      type,
      slot: name,
      title: title.trim(),
    };
    const issue = dataTileProblem(next, new Set(slot.data.fields));
    if (issue !== undefined) {
      setError(issue);
      return;
    }
    onSave(next as DataTile);
  }
  return (
    <form className="data-tile-form" onSubmit={submit} ref={form}>
      <label>
        Tile title
        <Input onChange={(event) => setTitle(event.target.value)} required value={title} />
      </label>
      <label>
        Slot name
        <Input
          onChange={(event) => {
            const next = event.target.value;
            setName(next);
            onSlot(next);
          }}
          pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,127}"
          required
          value={name}
        />
      </label>
      <label>
        Tile type
        <select
          onChange={(event) => {
            const next = event.target.value as DataTile['type'];
            setType(next);
            setConfig(JSON.stringify(examples[next], null, 2));
          }}
          value={type}
        >
          <option value="chart">Chart</option>
          <option value="kpi">KPI</option>
          <option value="table">Table</option>
          <option value="text">Text</option>
        </select>
      </label>
      {slot?.state === 'ready' && (
        <p>Slot fields: {slot.data.fields.join(', ') || 'None declared'}</p>
      )}
      <label>
        {type === 'chart' ? 'Vega-Lite specification' : 'Tile settings'}
        <textarea
          onChange={(event) => setConfig(event.target.value)}
          rows={8}
          spellCheck={false}
          value={config}
        />
      </label>
      {error !== undefined && <p role="alert">{error}</p>}
      <div className="data-tile-actions">
        <Button type="button" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant="primary">
          Save tile
        </Button>
      </div>
    </form>
  );
}
