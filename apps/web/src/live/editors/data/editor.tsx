import { Button } from '@cloudflare/kumo/components/button';
import { Empty } from '@cloudflare/kumo/components/empty';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { DotsSixVerticalIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import {
  applyDataOperation,
  dataColumns,
  dataMaps,
  dataTileProblem,
  dataTileSlot,
  type DataPosition,
  type DataTile,
  validDataPosition,
} from '@shelf/core/live/data';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import GridLayout, { type Layout, noCompactor, useContainerWidth } from 'react-grid-layout';
import { Doc } from 'yjs';

import { connectLiveYjs } from '../../connection/yjs.js';
import type {
  LiveEditorModule,
  LiveEditorProps,
  LiveSyncSource,
  LiveSyncState,
  SealedDataSource,
} from '../../editor-module.js';
import { editor as placeholder } from '../../placeholder-editor.js';
import { useViewScroll } from '../../view-scroll.js';
import { editorViewKey } from '../../view-state.js';
import { SlotFreshness } from '../../slot-freshness.js';
import { type DataSlotSource, useSealedSlotSource, useSlots } from './slot-data.js';
import { TileForm } from './tile-form.js';
import { TileBody } from './tile.js';
import 'react-grid-layout/css/styles.css';
import './editor.css';

interface DashboardProps {
  viewKey: string;
  artifactId: string;
  source: DataSlotSource;
  document: Doc;
  provider: HocuspocusProvider | null;
  editable: boolean;
}

function nextPosition(
  type: DataTile['type'] | undefined,
  placements: readonly DataPosition[],
): DataPosition {
  const w = type === 'kpi' ? 3 : 6;
  const h = type === 'kpi' || type === 'text' ? 4 : 6;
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

function Dashboard({ artifactId, source, document, provider, editable, viewKey }: DashboardProps) {
  const body = useRef<HTMLDivElement>(null);
  useViewScroll(body, viewKey);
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
  const names = [...new Set(entries.flatMap(([, tile]) => dataTileSlot(tile) ?? []))].sort();
  const slots = useSlots(source, artifactId, names, provider);
  const draftSlot = editing?.slot;
  const draftNames =
    draftSlot && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(draftSlot) ? [draftSlot] : [];
  const draft = useSlots(source, artifactId, draftNames, provider);
  const occupied = [...layout.values()].filter(validDataPosition);
  const placements = entries.map(([id, tile]) => {
    const stored = layout.get(id);
    const position = validDataPosition(stored) ? stored : nextPosition(tile?.type, occupied);
    if (position !== stored) occupied.push(position);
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
          layout: { [id]: { ...nextPosition(tile.type, placements) } },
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
      if (!tiles.has(id)) return null;
      const slotName = dataTileSlot(tile);
      const slot = slotName === undefined ? undefined : slots.get(slotName);
      const title =
        typeof tile?.title === 'string' && tile.title.trim() ? tile.title : 'Invalid tile';
      return (
        <div key={id} className="data-grid-item" data-wide={position.w >= dataColumns / 2}>
          <section className="data-tile" aria-label={title}>
            <header className="data-tile-header">
              {editable && desktop && (
                <span className="data-tile-grip" aria-hidden="true">
                  <DotsSixVerticalIcon />
                </span>
              )}
              <div className="data-tile-heading">
                <h2>{title}</h2>
                <div className="data-tile-meta">
                  <span>{slotName}</span>
                  {slot?.state === 'ready' && (
                    <SlotFreshness data={slot.data} sealed={source.kind === 'sealed'} />
                  )}
                </div>
              </div>
              {editable && (
                <div className="data-tile-actions data-tile-controls">
                  {slotName !== undefined && dataTileProblem(tile) === undefined && (
                    <Button
                      aria-label={`Edit ${title}`}
                      icon={<PencilSimpleIcon />}
                      onClick={() => setEditing({ id, slot: slotName })}
                      shape="square"
                      size="sm"
                      variant="secondary"
                    />
                  )}
                  <Button
                    aria-label={`Remove ${title}`}
                    icon={<TrashIcon />}
                    onClick={() => applyDataOperation(document, { op: 'deleteTile', tileId: id })}
                    shape="square"
                    size="sm"
                    variant="secondary"
                  />
                </div>
              )}
            </header>
            <div
              className="data-tile-body"
              data-tile-type={typeof tile?.type === 'string' ? tile.type : undefined}
            >
              <TileBody tile={tile} slot={slot} sealed={source.kind === 'sealed'} />
            </div>
          </section>
        </div>
      );
    });
  return (
    <div className="data-dashboard" ref={body}>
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
      {editing !== undefined && (
        <TileForm
          key={editing.id}
          editable={editable}
          tile={
            dataTileProblem(tiles.get(editing.id)) === undefined ? tiles.get(editing.id) : undefined
          }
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

function ConnectedData(props: LiveEditorProps) {
  const { artifactId, permission, sync, onSync } = props;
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

  if (provider === null || sync === undefined) {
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
      viewKey={editorViewKey(props)}
      artifactId={artifactId}
      document={provider.document}
      source={sync}
      provider={provider}
      editable={state?.connection === 'connected' && state.permission === 'edit'}
    />
  );
}

export function PinnedDataDashboard({
  artifactId,
  source,
  viewKey,
}: {
  artifactId: string;
  source: SealedDataSource;
  viewKey: string;
}) {
  const [state, setState] = useState<{
    path: string;
    document?: Doc;
  }>();
  const path = source.entryUrl('content.json');
  const slotSource = useSealedSlotSource(source);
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
    void load(path)
      .then((content) => {
        const snapshot = content as {
          tiles: Record<string, DataTile>;
          layout: Record<string, DataPosition>;
        };
        if (controller.signal.aborted) return undefined;
        const { tiles, layout } = dataMaps(document);
        for (const [id, tile] of Object.entries(snapshot.tiles)) tiles.set(id, tile);
        for (const [id, position] of Object.entries(snapshot.layout)) layout.set(id, position);
        setState({ path, document });
        return undefined;
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ path });
      });
    return () => {
      controller.abort();
      document.destroy();
    };
  }, [path]);
  if (state?.path !== path || slotSource === undefined) return <output>Loading dashboard…</output>;
  if (state.document === undefined) return <output>The sealed dashboard is unavailable.</output>;
  return (
    <Dashboard
      key={path}
      viewKey={viewKey}
      artifactId={artifactId}
      document={state.document}
      source={slotSource}
      provider={null}
      editable={false}
    />
  );
}

export const editor: LiveEditorModule = {
  mount(container, props) {
    if (props.sync === undefined && props.sealedSource === undefined)
      return placeholder.mount(container, props);
    const stage = container.appendChild(document.createElement('div'));
    const root = createRoot(stage);
    const update = (next: LiveEditorProps) =>
      root.render(
        next.sealedSource === undefined ? (
          <ConnectedData {...next} />
        ) : (
          <PinnedDataDashboard
            artifactId={next.artifactId}
            source={next.sealedSource}
            viewKey={editorViewKey(next)}
          />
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
