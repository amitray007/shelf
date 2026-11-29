import { Button } from '@cloudflare/kumo/components/button';
import { Empty } from '@cloudflare/kumo/components/empty';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { DotsSixVerticalIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import {
  applyDataOperation,
  dataColumns,
  dataMaps,
  type DataPosition,
  type DataTile,
} from '@shelf/core/live/data';
import { useEffect, useEffectEvent, useState } from 'react';
import { createRoot } from 'react-dom/client';
import GridLayout, { type Layout, noCompactor, useContainerWidth } from 'react-grid-layout';
import { Doc } from 'yjs';

import { connectLiveYjs } from '../../connection/yjs.js';
import type {
  LiveEditorModule,
  LiveEditorProps,
  LiveSyncSource,
  LiveSyncState,
} from '../../editor-module.js';
import { editor as placeholder } from '../../placeholder-editor.js';
import {
  type DataShareSource,
  type DataSlotSource,
  type SealedDataSource,
  dataSharePath,
  useSlots,
} from './slot-data.js';
import { TileForm } from './tile-form.js';
import { Freshness, TileBody } from './tile.js';
import 'react-grid-layout/css/styles.css';
import './editor.css';

interface DashboardProps {
  artifactId: string;
  source: DataSlotSource;
  document: Doc;
  provider: HocuspocusProvider | null;
  editable: boolean;
}

function nextPosition(tile: DataTile, placements: readonly DataPosition[]): DataPosition {
  const w = tile.type === 'kpi' ? 3 : 6;
  const h = tile.type === 'kpi' || tile.type === 'text' ? 4 : 6;
  const next = { x: 0, y: Number.POSITIVE_INFINITY, w, h };
  for (let x = 0; x <= dataColumns - w; x++) {
    const y = placements.reduce(
      (bottom, item) =>
        x < item.x + item.w && x + w > item.x ? Math.max(bottom, item.y + item.h) : bottom,
      0,
    );
    if (y < next.y) Object.assign(next, { x, y });
  }
  return next;
}

function Dashboard({ artifactId, source, document, provider, editable }: DashboardProps) {
  const { tiles, layout } = dataMaps(document);
  const [, render] = useState(0);
  const [editing, setEditing] = useState<{ id: string; slot: string }>();
  const { width, containerRef, mounted } = useContainerWidth();
  const desktop = mounted && width >= 920;
  useEffect(() => {
    const changed = () => render((current) => current + 1);
    document.on('update', changed);
    changed();
    return () => document.off('update', changed);
  }, [document]);

  const entries = [...tiles].sort(([first], [second]) => first.localeCompare(second));
  const names = [...new Set(entries.map(([, tile]) => tile.slot))].sort();
  const slots = useSlots(source, artifactId, names, provider);
  const draftSlot = editing?.slot;
  const draftNames =
    draftSlot && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(draftSlot) ? [draftSlot] : [];
  const draft = useSlots(source, artifactId, draftNames, provider);
  const occupied = [...layout.values()];
  const placements = entries.map(([id, tile]) => {
    const stored = layout.get(id);
    const position = stored ?? nextPosition(tile, occupied);
    if (stored === undefined) occupied.push(position);
    return { i: id, ...position, maxH: 40, minH: 3, minW: 3 };
  });

  function changeLayout(next: Layout) {
    if (!editable) return;
    const changes = Object.fromEntries(
      next.flatMap(({ i, x, y, w, h }) => {
        const before = placements.find((item) => item.i === i);
        if (before?.x === x && before.y === y && before.w === w && before.h === h) return [];
        return [[i, { x, y, w, h }]];
      }),
    );
    applyDataOperation(document, { op: 'setLayout', layout: changes });
  }

  function saveTile(id: string, tile: DataTile) {
    const insertion = !tiles.has(id);
    document.transact(() => {
      applyDataOperation(document, { op: 'upsertTile', tileId: id, tile: { ...tile } });
      if (insertion) {
        applyDataOperation(document, {
          op: 'setLayout',
          layout: { [id]: { ...nextPosition(tile, placements) } },
        });
      }
    });
    setEditing(undefined);
  }

  const cards = placements
    .toSorted((a, b) => a.y - b.y || a.x - b.x)
    .map((position) => {
      const id = position.i;
      const tile = tiles.get(id);
      if (tile === undefined) return null;
      const slot = slots.get(tile.slot);
      return (
        <div key={id} className="data-grid-item" data-wide={position.w >= dataColumns / 2}>
          <section className="data-tile" aria-label={tile.title}>
            <header className="data-tile-header">
              {editable && desktop && (
                <span className="data-tile-grip" aria-hidden="true">
                  <DotsSixVerticalIcon />
                </span>
              )}
              <div className="data-tile-heading">
                <h2>{tile.title}</h2>
                <div className="data-tile-meta">
                  <span>{tile.slot}</span>
                  <Freshness createdAt={slot?.state === 'ready' ? slot.data.createdAt : null} />
                </div>
              </div>
              {editable && (
                <div className="data-tile-actions data-tile-controls">
                  <Button
                    aria-label={`Edit ${tile.title}`}
                    icon={<PencilSimpleIcon />}
                    onClick={() => setEditing({ id, slot: tile.slot })}
                    shape="square"
                    size="sm"
                    variant="secondary"
                  />
                  <Button
                    aria-label={`Remove ${tile.title}`}
                    icon={<TrashIcon />}
                    onClick={() => applyDataOperation(document, { op: 'deleteTile', tileId: id })}
                    shape="square"
                    size="sm"
                    variant="secondary"
                  />
                </div>
              )}
            </header>
            <div className="data-tile-body" data-tile-type={tile.type}>
              <TileBody tile={tile} slot={slot} />
            </div>
          </section>
        </div>
      );
    });
  return (
    <div className="data-dashboard">
      {editable && (
        <div className="data-toolbar">
          <Button
            icon={<PlusIcon />}
            onClick={() => setEditing({ id: crypto.randomUUID(), slot: '' })}
            disabled={entries.length >= 100}
            variant="primary"
          >
            Add tile
          </Button>
        </div>
      )}
      {editable && editing !== undefined && (
        <TileForm
          key={editing.id}
          tile={tiles.get(editing.id)}
          slot={draft.get(editing.slot)}
          onSlot={(slot) => setEditing({ ...editing, slot })}
          onClose={() => setEditing(undefined)}
          onSave={(tile) => saveTile(editing.id, tile)}
        />
      )}
      {entries.length === 0 && editing === undefined && (
        <Empty
          title="No tiles yet"
          {...(editable && {
            description: 'Add a tile and connect it to a declared data slot.',
            commandLine: 'shelf live push --artifact <id> --slot <name> --file data.json',
          })}
        />
      )}
      <div className="data-grid-container" ref={containerRef}>
        {desktop ? (
          <GridLayout
            width={width}
            layout={placements}
            compactor={noCompactor}
            gridConfig={{
              cols: dataColumns,
              rowHeight: 34,
              margin: [12, 12],
              containerPadding: [0, 0],
            }}
            dragConfig={{ enabled: editable, handle: '.data-tile-grip' }}
            resizeConfig={{ enabled: editable }}
            onDragStop={changeLayout}
            onResizeStop={changeLayout}
          >
            {cards}
          </GridLayout>
        ) : (
          <div className="data-grid-stack">{cards}</div>
        )}
      </div>
    </div>
  );
}

function ConnectedData({ artifactId, permission, sync, onSync }: LiveEditorProps) {
  const [provider, setProvider] = useState<HocuspocusProvider | null>(null);
  const [state, setState] = useState<LiveSyncState>();
  const notify = useEffectEvent((next: LiveSyncState) => onSync?.(next));
  const kind = sync?.kind;
  const shareId = sync?.kind === 'protected' ? sync.shareId : undefined;
  const selector = sync?.kind === 'public' ? sync.selector : undefined;
  useEffect(() => {
    const source: LiveSyncSource | undefined =
      kind === 'member'
        ? { kind }
        : shareId !== undefined
          ? { kind: 'protected', shareId }
          : selector !== undefined
            ? { kind: 'public', selector }
            : undefined;
    if (source === undefined) return;
    return connectLiveYjs({
      artifactId,
      source,
      edit: permission === 'edit',
      onDocument: setProvider,
      onState(next) {
        setState(next);
        notify(next);
      },
    });
  }, [artifactId, kind, permission, selector, shareId]);

  if (provider === null || state?.connection !== 'connected' || sync === undefined) {
    return (
      <output>
        {state?.connection === 'offline'
          ? 'Dashboard unavailable while offline.'
          : 'Loading dashboard…'}
      </output>
    );
  }
  return (
    <Dashboard
      key={provider.document.clientID}
      artifactId={artifactId}
      document={provider.document}
      source={sync}
      provider={provider}
      editable={state.permission === 'edit'}
    />
  );
}

export function PinnedDataDashboard({
  artifactId,
  source,
}: {
  artifactId: string;
  source: DataShareSource | SealedDataSource;
}) {
  const [state, setState] = useState<{
    path: string;
    document?: Doc;
    slots?: Extract<DataSlotSource, { kind: 'sealed' }>['slots'];
  }>();
  const path =
    source.kind === 'sealed' ? source.entryUrl('content.json') : `${dataSharePath(source)}/data`;
  const slotsPath = source.kind === 'sealed' ? source.entryUrl('slots.json') : undefined;
  useEffect(() => {
    const controller = new AbortController();
    const document = new Doc();
    async function load(url: string) {
      const response = await fetch(url, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('The sealed dashboard is unavailable.');
      return response.json() as Promise<unknown>;
    }
    void Promise.all([load(path), slotsPath === undefined ? undefined : load(slotsPath)])
      .then(([content, index]) => {
        const snapshot = content as {
          tiles: Record<string, DataTile>;
          layout: Record<string, DataPosition>;
        };
        if (controller.signal.aborted) return undefined;
        const { tiles, layout } = dataMaps(document);
        for (const [id, tile] of Object.entries(snapshot.tiles)) tiles.set(id, tile);
        for (const [id, position] of Object.entries(snapshot.layout)) layout.set(id, position);
        const slots = index as Extract<DataSlotSource, { kind: 'sealed' }>['slots'] | undefined;
        setState({ path, document, ...(slots === undefined ? {} : { slots }) });
        return undefined;
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ path });
      });
    return () => {
      controller.abort();
      document.destroy();
    };
  }, [path, slotsPath]);
  if (state?.path !== path) return <output>Loading dashboard…</output>;
  if (state.document === undefined) return <output>The sealed dashboard is unavailable.</output>;
  return (
    <Dashboard
      key={path}
      artifactId={artifactId}
      document={state.document}
      source={source.kind === 'sealed' ? { ...source, slots: state.slots ?? [] } : source}
      provider={null}
      editable={false}
    />
  );
}

export const editor: LiveEditorModule = {
  mount(container, props) {
    if (props.sync === undefined && props.pinnedDataSource === undefined)
      return placeholder.mount(container, props);
    const stage = container.appendChild(document.createElement('div'));
    const root = createRoot(stage);
    const update = (next: LiveEditorProps) =>
      root.render(
        next.pinnedDataSource === undefined ? (
          <ConnectedData {...next} />
        ) : (
          <PinnedDataDashboard artifactId={next.artifactId} source={next.pinnedDataSource} />
        ),
      );
    update(props);
    return {
      update,
      dispose() {
        stage.remove();
        queueMicrotask(() => root.unmount());
      },
    };
  },
};
