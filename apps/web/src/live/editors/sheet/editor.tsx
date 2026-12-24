/* oxlint-disable shadcn/no-unknown-classes -- Virtualized grid styles are in sheet.css. */
/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Only the visible cells exist in the virtual grid. */
import type { LiveSealedSlotEntry, LiveSlotStatus } from '@shelf/contracts';
import { Button } from '@cloudflare/kumo/components/button';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Tooltip, TooltipProvider } from '@cloudflare/kumo/components/tooltip';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { CaretDownIcon, PlusIcon, RobotIcon } from '@phosphor-icons/react';
import {
  boundCells,
  columnName,
  insertSheetAxis,
  pasteSheetCells,
  projectSheetBindings,
  setSheetCells,
  sheetCellId,
  sheetInputs,
  sheetModel,
  type EngineCell,
  type SheetAxes,
  type SheetBinding,
  type SheetInput,
} from '@shelf/core/live/sheets';
import {
  type ClipboardEvent,
  type KeyboardEvent,
  useCallback,
  useEffectEvent,
  type CSSProperties,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import * as Y from 'yjs';
import { isPhone, usePhone } from '../../../components/sheet/phone.js';
import { connectLiveYjs } from '../../connection/yjs.js';
import type {
  LiveEditorModule,
  LiveEditorProps,
  LiveSyncState,
  LiveSyncSource,
} from '../../editor-module.js';
import { SlotFreshness, type SlotFreshnessData } from '../../slot-freshness.js';
import {
  editorViewKey,
  readViewState,
  scrollPosition,
  type ScrollPosition,
  viewStateWriter,
} from '../../view-state.js';
import { formatClipboard, parseClipboard } from './clipboard.js';
import './sheet.css';
import {
  fetchLiveRead,
  readSealedSlotRows,
  sealedSlotFreshness,
  useSealedSlotSource,
} from '../data/slot-data.js';

interface Position {
  row: number;
  column: number;
}

const origin = { row: 0, column: 0 };
const rowHeader = 56;
const columnWidth = 112;
const clampWidth = (width: number) => Math.max(64, Math.min(600, width));
interface Draft {
  id: string;
  input: string;
  axes: SheetAxes;
}

const noBindingInputs: [string, SheetInput][] = [];
interface BindingProjection {
  cells: [string, SheetInput][];
  slots?: LiveSlotStatus[];
  error: string;
}
const emptyBindingProjection: BindingProjection = { cells: noBindingInputs, error: '' };

function cellKey(rows: string[], columns: string[], { row, column }: Position) {
  return sheetCellId(rows[row] ?? '', columns[column] ?? '');
}

interface SheetView extends ScrollPosition {
  rowId: string | undefined;
  columnId: string | undefined;
}

function readSheetView(key: string, rows: string[], columns: string[]) {
  const state = readViewState(key);
  if (
    state === null ||
    typeof state !== 'object' ||
    !('rowId' in state) ||
    typeof state.rowId !== 'string' ||
    !('columnId' in state) ||
    typeof state.columnId !== 'string'
  )
    return undefined;
  const row = rows.indexOf(state.rowId);
  const column = columns.indexOf(state.columnId);
  const scroll = scrollPosition(state);
  if (row !== -1 && column !== -1 && scroll !== undefined)
    return { active: { row, column }, scroll };
  return undefined;
}

function useValues(inputs: EngineCell[]) {
  const worker = useRef<Worker | null>(null);
  const version = useRef(0);
  const [computed, setComputed] = useState({ inputs, values: [] as string[], error: '' });
  useEffect(() => {
    // oxlint-disable-next-line unicorn/relative-url-style -- Vite detects the relative worker entry here.
    const instance = new Worker(new URL('./sheet-worker.ts', import.meta.url), { type: 'module' });
    worker.current = instance;
    return () => {
      worker.current = null;
      instance.terminate();
    };
  }, []);
  useEffect(() => {
    const instance = worker.current;
    if (!instance) return;
    const current = ++version.current;
    const onMessage = (
      event: MessageEvent<{ version: number; values?: string[]; error?: string }>,
    ) => {
      if (event.data.version === current)
        setComputed({ inputs, values: event.data.values ?? [], error: event.data.error ?? '' });
    };
    const onError = () => setComputed({ inputs, values: [], error: 'Calculation is unavailable.' });
    instance.addEventListener('message', onMessage);
    instance.addEventListener('error', onError);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A worker message has a dedicated recipient.
    instance.postMessage({ version: current, inputs });
    return () => {
      instance.removeEventListener('message', onMessage);
      instance.removeEventListener('error', onError);
    };
  }, [inputs]);
  return computed;
}

function useBindingInputs(
  artifactId: string,
  sync: LiveSyncSource | undefined,
  bindingKey: string,
  provider: HocuspocusProvider | undefined,
) {
  const [data, setData] = useState(emptyBindingProjection);
  const path =
    sync?.kind === 'protected'
      ? `/api/v1/public/shares/${encodeURIComponent(sync.shareId)}/live/sheet-bindings`
      : sync?.kind === 'public'
        ? `/api/v1/public/shares/by-selector/${encodeURIComponent(sync.selector)}/live/sheet-bindings`
        : `/api/v1/live/artifacts/${encodeURIComponent(artifactId)}/sheet-bindings`;
  useEffect(() => {
    if (!sync || bindingKey === '[]') return;
    let active: AbortController | undefined;
    async function update() {
      active?.abort();
      const controller = new AbortController();
      active = controller;
      const { signal } = controller;
      try {
        await fetchLiveRead(path, signal, async (response) => {
          if (!response.ok) {
            const { error } = (await response.json()) as {
              error?: { code: string; message: string };
            };
            if (!signal.aborted && error?.code === 'LIVE_STATE_TOO_LARGE')
              setData({ cells: noBindingInputs, error: error.message });
            return;
          }
          const result = (await response.json()) as Omit<BindingProjection, 'error'>;
          if (!signal.aborted) setData({ ...result, error: '' });
        });
      } catch {
        // A reconnect or slot update will refresh the projection.
      }
    }
    function onStateless({ payload }: { payload: string }) {
      if (payload.startsWith('slot: ')) void update();
    }
    function onSynced({ state }: { state: boolean }) {
      if (state) void update();
    }
    provider?.on('stateless', onStateless);
    provider?.on('synced', onSynced);
    void update();
    return () => {
      active?.abort();
      provider?.off('stateless', onStateless);
      provider?.off('synced', onSynced);
    };
  }, [bindingKey, path, provider, sync]);
  return bindingKey === '[]' ? emptyBindingProjection : data;
}

interface Cursor {
  id: number;
  name: string;
  agent: boolean;
  status: string;
}

function cursorColor({ name, agent }: Cursor) {
  if (agent) return 'var(--proof)';
  const palette = ['--action-ink', '--warning', '--danger', '--text-subtle'];
  let hash = 2_166_136_261;
  for (const character of name) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 16_777_619);
  }
  return `var(${palette[(hash >>> 0) % palette.length]})`;
}

function CursorFlag({ cursor }: { cursor: Cursor }) {
  return (
    <span className="sheet-cursor" style={{ '--sheet-peer': cursorColor(cursor) } as CSSProperties}>
      {cursor.agent && <RobotIcon aria-hidden="true" size="1em" />}
      <span>{cursor.name}</span>
      {cursor.status && <span className="sheet-cursor-status">{cursor.status}</span>}
    </span>
  );
}

function remoteCursors(provider: HocuspocusProvider) {
  const model = sheetModel(provider.document);
  const cursors = new Map<string, Cursor[]>();
  for (const [id, peer] of provider.awareness?.getStates() ?? []) {
    if (id === provider.document.clientID || !peer.cursor || typeof peer.name !== 'string')
      continue;
    try {
      const row = Y.createAbsolutePositionFromRelativePosition(
        peer.cursor.anchor,
        provider.document,
      );
      const column = Y.createAbsolutePositionFromRelativePosition(
        peer.cursor.head,
        provider.document,
      );
      if (row?.type !== model.rows || column?.type !== model.columns) continue;
      const rowId = model.rows.get(row.index);
      const columnId = model.columns.get(column.index);
      if (rowId && columnId) {
        const cell = sheetCellId(rowId, columnId);
        const agent = peer.kind === 'agent';
        const cursor = {
          id,
          name: peer.name,
          agent,
          status: agent && typeof peer.status === 'string' ? peer.status : '',
        };
        const peers = cursors.get(cell) ?? [];
        peers.push(cursor);
        cursors.set(cell, peers);
      }
    } catch {
      // Other editor cursor shapes are irrelevant to this grid.
    }
  }
  return cursors;
}

function columnOffsets(
  columns: readonly string[],
  widths: { get(id: string): number | undefined },
) {
  const offsets = [rowHeader];
  for (const id of columns)
    offsets.push((offsets.at(-1) ?? rowHeader) + (widths.get(id) ?? columnWidth));
  return offsets;
}

function projectGrid(model: ReturnType<typeof sheetModel>) {
  const rows = model.rows.toArray();
  const columns = model.columns.toArray();
  return {
    rows,
    columns,
    offsets: columnOffsets(columns, model.widths),
    bound: boundCells(model),
    bindingKey: JSON.stringify([...model.bindings]),
    slotNames: [...new Set([...model.bindings.values()].map(({ slot }) => slot))],
    inputs: sheetInputs(rows, columns, model.cells, model.inserted),
  };
}

function SheetSlotFreshness({
  names,
  slots,
  sealed,
}: {
  names: readonly string[];
  slots: readonly ({ slotName: string } & SlotFreshnessData)[];
  sealed: boolean;
}) {
  const byName = new Map(slots.map((slot) => [slot.slotName, slot]));
  return (
    <ul aria-label="Bound data slots" className="sheet-slot-freshness">
      {names.map((name) => (
        <li key={name}>
          <span>{name}</span>
          <SlotFreshness
            data={byName.get(name) ?? sealedSlotFreshness(undefined)}
            sealed={sealed}
          />
        </li>
      ))}
    </ul>
  );
}

function Grid({
  artifactId,
  viewKey,
  projection,
  document,
  editable,
  provider,
  sync,
  sealedSlots,
  initialIssue = '',
  onPendingInput,
}: {
  artifactId: string;
  viewKey: string;
  projection: ReturnType<typeof projectGrid>;
  document?: Y.Doc;
  editable: boolean;
  provider?: HocuspocusProvider;
  sync?: LiveSyncSource | undefined;
  sealedSlots?: ({ slotName: string } & SlotFreshnessData)[] | undefined;
  initialIssue?: string;
  onPendingInput?: (input: string | undefined) => void;
}) {
  const model = document === undefined ? undefined : sheetModel(document);
  const [presence, setPresence] = useState(() =>
    provider ? remoteCursors(provider) : new Map<string, Cursor[]>(),
  );
  const { rows, columns, bound } = projection;
  const [selection, setSelection] = useState(
    () => readSheetView(viewKey, rows, columns) ?? { active: origin, scroll: undefined },
  );
  const { active, scroll: initialScroll } = selection;
  const [anchor, setAnchor] = useState(active);
  const [draft, setDraft] = useState<Draft | null>(null);
  // Text entered before the connection dropped waits here until the sheet is editable again.
  const [unsaved, setUnsaved] = useState<Draft | null>(null);
  const [issue, setIssue] = useState(initialIssue);
  const resize = useRef<{ id: string; start: number; width: number } | null>(null);
  const [resized, setResized] = useState<{ id: string; width: number } | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const formula = useRef<HTMLInputElement>(null);
  const [view, setView] = useState({ top: 0, left: 0, height: 500, width: 900 });
  const rowHeight = usePhone() ? 44 : 40;
  const tappedAgain = useRef(false);

  useEffect(() => {
    if (!provider || !document) return;
    const update = () => setPresence(remoteCursors(provider));
    provider.on('awarenessUpdate', update);
    document.on('update', update);
    return () => {
      provider.off('awarenessUpdate', update);
      document.off('update', update);
    };
  }, [document, provider]);
  const writer = useRef<ReturnType<typeof viewStateWriter<SheetView>>>(null);
  const saveView = (element: HTMLDivElement, position: Position) =>
    writer.current?.save({
      rowId: rows[position.row],
      columnId: columns[position.column],
      top: element.scrollTop,
      left: element.scrollLeft,
    });
  const saveScroll = useEffectEvent((element: HTMLDivElement) => saveView(element, active));

  useLayoutEffect(() => {
    const element = grid.current;
    if (!element) return;
    if (initialScroll) element.scrollTo({ ...initialScroll, behavior: 'instant' });
    const state = viewStateWriter<SheetView>(viewKey);
    writer.current = state;
    let top = element.scrollTop;
    let left = element.scrollLeft;
    const measure = () =>
      setView({
        top: element.scrollTop,
        left: element.scrollLeft,
        height: element.clientHeight,
        width: element.clientWidth,
      });
    const scroll = () => {
      measure();
      if (top === element.scrollTop && left === element.scrollLeft) return;
      top = element.scrollTop;
      left = element.scrollLeft;
      saveScroll(element);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    element.addEventListener('scroll', scroll, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener('scroll', scroll);
      writer.current = null;
      state.dispose();
    };
  }, [initialScroll, viewKey]);
  const resizeColumn = resized ? columns.indexOf(resized.id) : -1;
  const resizeDelta =
    resized && resizeColumn >= 0
      ? resized.width -
        ((projection.offsets[resizeColumn + 1] ?? 0) - (projection.offsets[resizeColumn] ?? 0))
      : 0;
  const offsets = projection.offsets.map((offset, index) =>
    index > resizeColumn ? offset + resizeDelta : offset,
  );
  const raw = useMemo(
    () =>
      new Map(
        projection.inputs.map(({ row, column, input }) => [
          cellKey(rows, columns, { row: row - 1, column: column - 1 }),
          input,
        ]),
      ),
    [columns, projection.inputs, rows],
  );
  const {
    cells: boundInputs,
    error: bindingError,
    slots,
  } = useBindingInputs(artifactId, sync, projection.bindingKey, provider);
  const freshness = sealedSlots ?? slots;
  const inputs = useMemo(
    () => [
      ...projection.inputs,
      ...sheetInputs(
        projection.rows,
        projection.columns,
        boundInputs.filter(([id]) => projection.bound.has(id)),
      ),
    ],
    [projection, boundInputs],
  );
  const computed = useValues(inputs);
  const values = useMemo(
    () =>
      new Map(
        (computed.inputs === inputs ? computed.inputs : []).map(({ row, column }, index) => [
          cellKey(rows, columns, { row: row - 1, column: column - 1 }),
          computed.values[index],
        ]),
      ),
    [columns, computed, inputs, rows],
  );
  const activeId = cellKey(rows, columns, active);
  const readonly = !editable || bound.has(activeId);

  function select(next: Position, extend = false) {
    setSelection((previous) => ({ ...previous, active: next }));
    if (grid.current) saveView(grid.current, next);
    if (!extend) setAnchor(next);
    setDraft(null);
    if (editable && model)
      provider?.awareness?.setLocalStateField('cursor', {
        anchor: Y.createRelativePositionFromTypeIndex(model.rows, next.row),
        head: Y.createRelativePositionFromTypeIndex(model.columns, next.column),
      });
  }

  function attempt(change: () => void, fallback: string) {
    try {
      change();
      setIssue('');
    } catch (error) {
      setIssue(error instanceof Error ? error.message : fallback);
    }
  }

  function apply(changes: ReadonlyMap<string, SheetInput>, axes?: SheetAxes) {
    if (!document || !model) return;
    attempt(() => setSheetCells(document, model, changes, axes), 'The cells could not be updated.');
  }

  function save({ id, input, axes }: Draft) {
    const format = model?.cells.get(id)?.format;
    apply(new Map([[id, { input, ...(format === undefined ? {} : { format }) }]]), axes);
  }

  function commit() {
    if (draft !== null) {
      if (editable) save(draft);
      else setUnsaved(draft);
    }
    setDraft(null);
  }

  const saveUnsaved = useEffectEvent((pending: Draft) => {
    save(pending);
    setUnsaved(null);
  });
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- The reconnect that allows this write arrives as a prop.
    if (editable && unsaved !== null) saveUnsaved(unsaved);
  }, [editable, unsaved]);

  const pendingInput = (draft ?? unsaved)?.input;
  useEffect(() => onPendingInput?.(pendingInput), [onPendingInput, pendingInput]);
  const unsavedInput = (id: string) => (unsaved?.id === id ? unsaved.input : undefined);
  const offlineNotice =
    !editable && pendingInput !== undefined
      ? 'The sheet is offline. Your text will be saved when it reconnects.'
      : '';

  function move(row: number, column: number, extend = false) {
    const next = {
      row: Math.max(0, Math.min(rows.length - 1, active.row + row)),
      column: Math.max(0, Math.min(columns.length - 1, active.column + column)),
    };
    select(next, extend);
    const element = grid.current;
    const left = offsets[next.column] ?? rowHeader;
    const right = offsets[next.column + 1] ?? left;
    if (!element) return;
    if (left < element.scrollLeft + rowHeader) element.scrollLeft = left - rowHeader;
    else if (right > element.scrollLeft + element.clientWidth)
      element.scrollLeft = right - element.clientWidth;
    if (next.row * rowHeight < element.scrollTop) element.scrollTop = next.row * rowHeight;
    else if ((next.row + 2) * rowHeight > element.scrollTop + element.clientHeight)
      element.scrollTop = (next.row + 2) * rowHeight - element.clientHeight;
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget) return;
    const movement: Record<string, [number, number]> = {
      ArrowUp: [-1, 0],
      ArrowDown: [1, 0],
      ArrowLeft: [0, -1],
      ArrowRight: [0, 1],
      Enter: [event.shiftKey ? -1 : 1, 0],
      Tab: [0, event.shiftKey ? -1 : 1],
    };
    const delta = movement[event.key];
    if (delta && rows.length && columns.length) {
      if (
        event.key === 'Tab' &&
        ((event.shiftKey && active.column === 0) ||
          (!event.shiftKey && active.column === columns.length - 1))
      )
        return;
      event.preventDefault();
      move(...delta, event.shiftKey && event.key.startsWith('Arrow'));
    } else if ((event.key === 'Backspace' || event.key === 'Delete') && editable) {
      event.preventDefault();
      clearRange();
    } else if (
      !readonly &&
      (event.key === 'F2' ||
        (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey))
    ) {
      event.preventDefault();
      setDraft({
        id: activeId,
        input: event.key === 'F2' ? (raw.get(activeId) ?? '') : event.key,
        axes: { rows, columns },
      });
      formula.current?.focus();
    }
  }

  const range = {
    top: Math.min(anchor.row, active.row),
    bottom: Math.max(anchor.row, active.row),
    left: Math.min(anchor.column, active.column),
    right: Math.max(anchor.column, active.column),
  };
  function clearRange() {
    const changes = new Map<string, SheetInput>();
    for (const cell of projection.inputs) {
      const row = cell.row - 1;
      const column = cell.column - 1;
      if (row < range.top || row > range.bottom || column < range.left || column > range.right)
        continue;
      const id = cellKey(rows, columns, { row, column });
      if (!bound.has(id)) changes.set(id, { input: '' });
    }
    if (changes.size > 0) apply(changes);
  }
  function copy(event: ClipboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget) return;
    const records: string[][] = [];
    for (let row = range.top; row <= range.bottom; row++) {
      const line: string[] = [];
      for (let column = range.left; column <= range.right; column++) {
        const id = cellKey(rows, columns, { row, column });
        line.push(raw.get(id) ?? values.get(id) ?? '');
      }
      records.push(line);
    }
    event.clipboardData.setData('text/plain', formatClipboard(records));
    event.preventDefault();
  }

  function paste(event: ClipboardEvent<HTMLDivElement>) {
    if (!editable || !document || !model || event.target !== event.currentTarget) return;
    event.preventDefault();
    const records = parseClipboard(event.clipboardData.getData('text/plain'));
    attempt(
      () => pasteSheetCells(document, model, { row: range.top, column: range.left }, records),
      'The cells could not be pasted.',
    );
  }

  function add(axis: 'rows' | 'columns') {
    if (!model) return;
    attempt(
      () => insertSheetAxis(model, axis, model[axis].length, [crypto.randomUUID()]),
      'The grid could not expand.',
    );
  }

  const startRow = Math.max(0, Math.floor(view.top / rowHeight) - 2);
  const endRow = Math.min(rows.length, Math.ceil((view.top + view.height) / rowHeight) + 2);
  const visibleColumns = columns.flatMap((id, index) => {
    const left = offsets[index] ?? rowHeader;
    const right = offsets[index + 1] ?? left;
    return right < view.left || left > view.left + view.width
      ? []
      : [{ id, index, left, width: right - left }];
  });
  return (
    <div className="sheet-editor">
      {editable && (
        <TooltipProvider>
          <div className="sheet-tools">
            <Tooltip
              content="Append a row to the sheet"
              render={
                <Button size="sm" variant="secondary" icon={PlusIcon} onClick={() => add('rows')}>
                  Add row
                </Button>
              }
            />
            <Tooltip
              content="Append a column to the sheet"
              render={
                <Button
                  size="sm"
                  variant="secondary"
                  icon={PlusIcon}
                  onClick={() => add('columns')}
                >
                  Add column
                </Button>
              }
            />
          </div>
        </TooltipProvider>
      )}
      <div className="sheet-formula">
        <span>
          {columnName(active.column)}
          {active.row + 1}
        </span>
        <input
          aria-label="Formula bar"
          enterKeyHint="done"
          ref={formula}
          aria-readonly={readonly}
          readOnly={readonly}
          value={
            draft?.input ??
            unsavedInput(activeId) ??
            raw.get(activeId) ??
            values.get(activeId) ??
            ''
          }
          onChange={(event) =>
            setDraft({
              id: draft?.id ?? activeId,
              input: event.target.value,
              axes: draft?.axes ?? { rows, columns },
            })
          }
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              grid.current?.focus();
            }
            if (event.key === 'Escape') setDraft(null);
          }}
        />
        {bound.has(activeId) && <span>Slot {bound.get(activeId)}</span>}
      </div>
      {freshness && projection.slotNames.length > 0 && (
        <SheetSlotFreshness
          names={projection.slotNames}
          slots={freshness}
          sealed={sealedSlots !== undefined}
        />
      )}
      {(offlineNotice || issue || bindingError || computed.error) && (
        <p role="alert">{offlineNotice || issue || bindingError || computed.error}</p>
      )}
      <div
        className="sheet-viewport"
        role="grid"
        aria-label="Sheet grid"
        aria-readonly={!editable}
        aria-activedescendant={`sheet-${activeId}`}
        aria-rowcount={rows.length + 1}
        aria-colcount={columns.length + 1}
        ref={grid}
        tabIndex={0}
        onKeyDown={keyDown}
        onCopy={copy}
        onPaste={paste}
      >
        <div
          className="sheet-grid"
          style={
            {
              '--sheet-width': `${offsets.at(-1)}px`,
              '--sheet-height': `${(rows.length + 1) * rowHeight}px`,
            } as CSSProperties
          }
        >
          <div
            role="row"
            className="sheet-head"
            style={{ '--sheet-height': `${rowHeight}px` } as CSSProperties}
          >
            <div
              className="sheet-corner"
              style={{ '--sheet-width': `${rowHeader}px` } as CSSProperties}
            />
            {visibleColumns.map(({ id, index, left, width }) => (
              <div
                className="sheet-cell"
                role="columnheader"
                aria-colindex={index + 2}
                key={id}
                style={
                  { '--sheet-left': `${left}px`, '--sheet-width': `${width}px` } as CSSProperties
                }
              >
                {editable && model ? (
                  <>
                    <DropdownMenu>
                      <DropdownMenu.Trigger
                        render={
                          <Button
                            size="xs"
                            variant="ghost"
                            aria-label={`Column ${columnName(index)} options`}
                          >
                            {columnName(index)} <CaretDownIcon aria-hidden="true" size={10} />
                          </Button>
                        }
                      />
                      <DropdownMenu.Content align="start">
                        <DropdownMenu.Item
                          onClick={() => model.widths.set(id, clampWidth(width - 16))}
                        >
                          Narrow column
                        </DropdownMenu.Item>
                        <DropdownMenu.Item
                          onClick={() => model.widths.set(id, clampWidth(width + 16))}
                        >
                          Widen column
                        </DropdownMenu.Item>
                        <DropdownMenu.Item onClick={() => model.widths.delete(id)}>
                          Reset column width
                        </DropdownMenu.Item>
                      </DropdownMenu.Content>
                    </DropdownMenu>
                    <div
                      className="sheet-resize"
                      onPointerDown={(event) => {
                        if (event.button !== 0 || !event.isPrimary) return;
                        event.preventDefault();
                        event.currentTarget.setPointerCapture(event.pointerId);
                        resize.current = { id, start: event.clientX, width };
                      }}
                      onPointerMove={(event) => {
                        const drag = resize.current;
                        if (drag?.id === id)
                          setResized({
                            id,
                            width: clampWidth(drag.width + event.clientX - drag.start),
                          });
                      }}
                      onPointerUp={(event) => {
                        const drag = resize.current;
                        if (drag?.id === id && event.clientX !== drag.start)
                          model.widths.set(id, clampWidth(drag.width + event.clientX - drag.start));
                      }}
                      onLostPointerCapture={() => {
                        resize.current = null;
                        setResized(null);
                      }}
                    />
                  </>
                ) : (
                  columnName(index)
                )}
              </div>
            ))}
          </div>
          {rows.slice(startRow, endRow).map((rowId, offset) => {
            const row = startRow + offset;
            return (
              <div
                role="row"
                aria-rowindex={row + 2}
                key={rowId}
                className="sheet-row"
                style={
                  {
                    '--sheet-top': `${(row + 1) * rowHeight}px`,
                    '--sheet-height': `${rowHeight}px`,
                  } as CSSProperties
                }
              >
                <div
                  className="sheet-row-number"
                  role="rowheader"
                  style={{ '--sheet-width': `${rowHeader}px` } as CSSProperties}
                >
                  {row + 1}
                </div>
                {visibleColumns.map(({ id, index: column, left, width }) => {
                  const key = sheetCellId(rowId, id);
                  const selected =
                    row >= range.top &&
                    row <= range.bottom &&
                    column >= range.left &&
                    column <= range.right;
                  const slot = bound.get(key);
                  const peers = presence.get(key);
                  return (
                    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- F2 and typing on the grid start editing.
                    <div
                      className="sheet-cell"
                      role="gridcell"
                      aria-colindex={column + 2}
                      aria-selected={selected}
                      id={`sheet-${key}`}
                      tabIndex={-1}
                      data-readonly={!editable || slot !== undefined}
                      aria-label={
                        slot ? `${columnName(column)}${row + 1}, slot ${slot}` : undefined
                      }
                      data-active={key === activeId}
                      data-peer={peers !== undefined}
                      data-bound={slot !== undefined}
                      key={key}
                      style={
                        {
                          '--sheet-left': `${left}px`,
                          '--sheet-width': `${width}px`,
                          '--sheet-peer': peers?.[0] && cursorColor(peers[0]),
                        } as CSSProperties
                      }
                      onMouseDown={(event) => {
                        event.preventDefault();
                        tappedAgain.current = key === activeId;
                        grid.current?.focus();
                        select({ row, column }, event.shiftKey);
                      }}
                      onDoubleClick={() => formula.current?.focus()}
                      // On a phone, a tap on the selected cell starts editing it.
                      onClick={() => {
                        if (tappedAgain.current && !readonly && isPhone()) formula.current?.focus();
                      }}
                    >
                      <span className="sheet-value">
                        {unsavedInput(key) ?? values.get(key) ?? raw.get(key) ?? ''}
                      </span>
                      {peers && (
                        <div className="sheet-cursors" aria-hidden="true">
                          {peers.map((cursor) => (
                            <CursorFlag key={cursor.id} cursor={cursor} />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function ConnectedGrid({
  provider,
  ...props
}: { provider: HocuspocusProvider } & Pick<LiveEditorProps, 'artifactId'> & {
    editable: boolean;
    viewKey: string;
    sync: LiveSyncSource | undefined;
    initialIssue: string;
    onPendingInput: (input: string | undefined) => void;
  }) {
  const { document } = provider;
  const [projection, setProjection] = useState(() => projectGrid(sheetModel(document)));
  useEffect(() => {
    const update = () => setProjection(projectGrid(sheetModel(document)));
    document.on('update', update);
    return () => document.off('update', update);
  }, [document]);
  return <Grid {...props} document={document} provider={provider} projection={projection} />;
}

interface SheetSnapshot {
  rows: string[];
  columns: string[];
  widths: [string, number][];
  bindings: [string, SheetBinding][];
  cells: EngineCell[];
  bindingValues?: 'slots';
  slots?: LiveSealedSlotEntry[];
}

function useSealedSheetInputs(
  snapshot: SheetSnapshot,
  source: LiveEditorProps['sealedSource'],
): { cells: EngineCell[]; slots: readonly LiveSealedSlotEntry[]; error?: string } | undefined {
  const { rows, columns, bindings, cells, bindingValues } = snapshot;
  const slotSource = useSealedSlotSource(
    bindingValues === 'slots' && bindings.length ? source : undefined,
  );
  const paths =
    slotSource === undefined
      ? undefined
      : JSON.stringify(
          slotSource.slots.map(({ slotName, path }) => [slotName, slotSource.entryUrl(path)]),
        );
  const [result, setResult] = useState<{
    paths: string;
    bindings: SheetSnapshot['bindings'];
    cells: EngineCell[];
    error?: string;
  }>();
  useEffect(() => {
    if (paths === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    const urls = new Map(JSON.parse(paths) as [string, string][]);
    void projectSheetBindings(bindings, (slot) => {
      signal.throwIfAborted();
      const url = urls.get(slot);
      return url === undefined ? Promise.resolve([]) : readSealedSlotRows(url, signal);
    })
      .then((inputs) => {
        if (!signal.aborted)
          setResult({ paths, bindings, cells: [...cells, ...sheetInputs(rows, columns, inputs)] });
        return undefined;
      })
      .catch((error: unknown) => {
        if (!signal.aborted)
          setResult({
            paths,
            bindings,
            cells,
            error: error instanceof Error ? error.message : 'Could not load the sealed sheet data.',
          });
      });
    return () => controller.abort();
  }, [paths, rows, columns, bindings, cells]);
  if (bindingValues !== 'slots' || bindings.length === 0)
    return { cells, slots: snapshot.slots ?? [] };
  if (result?.paths !== paths || result?.bindings !== bindings || slotSource === undefined)
    return undefined;
  return { ...result, slots: slotSource.slots };
}

function SealedSheet({
  artifactId,
  viewKey,
  snapshot,
  sealedSource,
}: {
  artifactId: string;
  snapshot: Readonly<Record<string, unknown>>;
  viewKey: string;
  sealedSource: LiveEditorProps['sealedSource'];
}) {
  const sealed = snapshot as unknown as SheetSnapshot;
  const { rows, columns, widths, bindings } = sealed;
  const result = useSealedSheetInputs(sealed, sealedSource);
  const cells = result?.cells ?? sealed.cells;
  const projection = useMemo(
    () => ({
      rows,
      columns,
      offsets: columnOffsets(columns, new Map(widths)),
      bound: new Map(
        bindings.flatMap(([, { rows: boundRows, columns: boundColumns, slot }]) =>
          boundRows.flatMap((row) =>
            boundColumns.map((column) => [sheetCellId(row, column), slot] as const),
          ),
        ),
      ),
      bindingKey: '[]',
      slotNames: [...new Set(bindings.map(([, { slot }]) => slot))],
      inputs: cells,
    }),
    [rows, columns, widths, bindings, cells],
  );

  if (result === undefined && sealedSource !== undefined)
    return <output>Loading sheet data…</output>;
  return (
    <>
      {result?.error && <p role="alert">{result.error}</p>}
      <Grid
        artifactId={artifactId}
        viewKey={viewKey}
        projection={projection}
        editable={false}
        sealedSlots={result?.slots.map((slot) => ({
          slotName: slot.slotName,
          ...sealedSlotFreshness(slot),
        }))}
      />
    </>
  );
}

function SheetEditor(props: LiveEditorProps) {
  const [session, setSession] = useState<{
    provider: HocuspocusProvider;
    generation: number;
    lostInput?: string | undefined;
  }>();
  const pendingInput = useRef<string>(undefined);
  const [holdsInput, setHoldsInput] = useState(false);
  const trackPendingInput = useCallback((input: string | undefined) => {
    pendingInput.current = input;
    setHoldsInput(input !== undefined);
  }, []);
  const [state, setState] = useState<LiveSyncState>();
  const sync = props.sync;
  const shouldEdit = props.permission === 'edit';
  const report = useEffectEvent((next: LiveSyncState) => props.onSync?.(next));
  useEffect(() => {
    if (state) report({ ...state, pendingInput: holdsInput });
  }, [holdsInput, state]);
  useEffect(() => {
    if (!sync) return;
    return connectLiveYjs({
      source: sync,
      artifactId: props.artifactId,
      edit: shouldEdit,
      onState: setState,
      onDocument(provider, restored) {
        const lostInput = pendingInput.current;
        setSession((prior) =>
          restored || prior?.provider !== provider
            ? { provider, generation: (prior?.generation ?? 0) + 1, lostInput }
            : prior,
        );
      },
    });
  }, [props.artifactId, shouldEdit, sync]);
  if (!session)
    return (
      <output>
        {state?.connection === 'offline' ? 'Sheet unavailable while offline.' : 'Loading sheet…'}
      </output>
    );
  return (
    <ConnectedGrid
      key={session.generation}
      viewKey={editorViewKey(props)}
      artifactId={props.artifactId}
      provider={session.provider}
      sync={sync}
      initialIssue={
        session.lostInput === undefined
          ? ''
          : `The sheet was replaced before this text was saved: ${session.lostInput}`
      }
      onPendingInput={trackPendingInput}
      editable={state?.permission === 'edit' && state.connection === 'connected'}
    />
  );
}

export const editor: LiveEditorModule = {
  mount(container, initial) {
    const root = createRoot(container);
    const update = (props: LiveEditorProps) =>
      root.render(
        props.snapshot === undefined ? (
          <SheetEditor {...props} />
        ) : (
          <SealedSheet
            artifactId={props.artifactId}
            viewKey={editorViewKey(props)}
            snapshot={props.snapshot}
            sealedSource={props.sealedSource}
          />
        ),
      );
    update(initial);
    return { update, dispose: () => queueMicrotask(() => root.unmount()) };
  },
};
