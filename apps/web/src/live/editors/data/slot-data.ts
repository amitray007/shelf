import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { LiveSealedSlotEntry, LiveSlotRow } from '@shelf/contracts';
import { useEffect, useState } from 'react';

import type { LiveSyncSource, SealedDataSource } from '../../editor-module.js';
import type { SlotFreshnessData } from '../../slot-freshness.js';

const MAX_SLOT_DOWNLOADS = 4;
const pendingDownloads = new Set<() => void>();
let activeDownloads = 0;

async function withSlotDownload<T>(signal: AbortSignal, read: () => Promise<T>) {
  signal.throwIfAborted();
  if (activeDownloads < MAX_SLOT_DOWNLOADS) {
    activeDownloads++;
  } else {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const abort = () => {
      pendingDownloads.delete(resolve);
      reject(signal.reason);
    };
    pendingDownloads.add(resolve);
    signal.addEventListener('abort', abort, { once: true });
    try {
      await promise;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
  try {
    signal.throwIfAborted();
    return await read();
  } finally {
    const next = pendingDownloads.values().next().value;
    if (next === undefined) {
      activeDownloads--;
    } else {
      pendingDownloads.delete(next);
      next();
    }
  }
}

function retryAfterMs(header: string | null) {
  if (header === null) return 0;
  if (/^\d+$/u.test(header)) return Number(header) * 1_000;
  return Math.max(0, Date.parse(header) - Date.now()) || 0;
}

async function waitForRetry(delay: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const abort = () => reject(signal.reason);
  const timer = setTimeout(resolve, delay);
  signal.addEventListener('abort', abort, { once: true });
  try {
    await promise;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

export function fetchLiveRead<T>(
  path: string,
  signal: AbortSignal,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  return withSlotDownload(signal, async () => {
    let backoff = 250;
    for (;;) {
      const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal });
      if (response.status !== 429) return read(response);
      const delay = Math.max(backoff, retryAfterMs(response.headers.get('Retry-After')));
      await response.body?.cancel();
      await waitForRetry(delay, signal);
      backoff = Math.min(backoff * 2, 5_000);
    }
  });
}

export interface SlotData extends SlotFreshnessData {
  fields: string[];
  rows: LiveSlotRow[];
}

export type DataSlotSource =
  | LiveSyncSource
  | (SealedDataSource & { slots: readonly LiveSealedSlotEntry[] });

export function sealedSlotFreshness(slot: LiveSealedSlotEntry | undefined): SlotFreshnessData {
  return { version: slot?.version ?? null, updatedAt: slot?.createdAt ?? null, staleAfter: null };
}

export function useSealedSlotSource(
  source: SealedDataSource | undefined,
): Extract<DataSlotSource, { kind: 'sealed' }> | undefined {
  const path = source?.entryUrl('slots.json');
  const [index, setIndex] = useState<{ path: string; slots: readonly LiveSealedSlotEntry[] }>();
  useEffect(() => {
    if (path === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load(url: string) {
      try {
        const response = await fetch(url, {
          credentials: 'same-origin',
          cache: 'no-store',
          signal,
        });
        if (!response.ok) throw new Error('Slot index unavailable.');
        const slots = (await response.json()) as LiveSealedSlotEntry[];
        if (!signal.aborted) setIndex({ path: url, slots: Array.isArray(slots) ? slots : [] });
      } catch {
        if (!signal.aborted) setIndex({ path: url, slots: [] });
      }
    }
    void load(path);
    return () => controller.abort();
  }, [path]);
  if (source === undefined || index === undefined || index.path !== path) return undefined;
  return { ...source, slots: index.slots };
}

export type DataShareSource = Exclude<LiveSyncSource, { kind: 'member' }>;

export function dataSharePath(source: DataShareSource): string {
  return source.kind === 'public'
    ? `/api/v1/public/shares/by-selector/${encodeURIComponent(source.selector)}/live`
    : `/api/v1/public/shares/${encodeURIComponent(source.shareId)}/live`;
}

export function slotPath(source: LiveSyncSource, artifactId: string, slot: string): string {
  const base =
    source.kind === 'member'
      ? `/api/v1/live/artifacts/${encodeURIComponent(artifactId)}`
      : dataSharePath(source);
  return `${base}/slots/${encodeURIComponent(slot)}`;
}

export type SlotState =
  | { state: 'ready'; data: SlotData; previous?: SlotData }
  | { state: 'error'; message: string };

function keepPrevious(next: SlotState, current: SlotState | undefined): SlotState {
  if (next.state !== 'ready' || current?.state !== 'ready' || next.data.version === null) {
    return next;
  }
  if (next.data.version === current.data.version && current.previous !== undefined) {
    return { ...next, previous: current.previous };
  }
  if (next.data.version - 1 === current.data.version) return { ...next, previous: current.data };
  return next;
}

type SlotRequest = { path: string; sealed?: LiveSealedSlotEntry };

function slotRequest(source: DataSlotSource, artifactId: string, name: string): SlotRequest | null {
  if (source.kind !== 'sealed') return { path: slotPath(source, artifactId, name) };
  const slot = source.slots.find(({ slotName }) => slotName === name);
  return slot ? { path: source.entryUrl(slot.path), sealed: slot } : null;
}

export function readSealedSlotRows(path: string, signal: AbortSignal): Promise<LiveSlotRow[]> {
  return fetchLiveRead(path, signal, async (response) => {
    if (!response.ok) throw new Error('The slot is missing or unavailable.');
    const rows = (await response.json()) as LiveSlotRow[];
    if (!Array.isArray(rows)) throw new Error('The slot data is invalid.');
    return rows;
  });
}

async function fetchSlot({ path, sealed }: SlotRequest, signal: AbortSignal): Promise<SlotState> {
  if (sealed !== undefined) {
    const rows = await readSealedSlotRows(path, signal);
    return {
      state: 'ready',
      data: {
        rows,
        fields: [...new Set(rows.flatMap(Object.keys))],
        ...sealedSlotFreshness(sealed),
      },
    };
  }
  return fetchLiveRead(path, signal, async (response) => {
    if (!response.ok) return { state: 'error', message: 'The slot is missing or unavailable.' };
    const data = (await response.json()) as SlotData;
    if (!Array.isArray(data.rows) || !Array.isArray(data.fields)) {
      return { state: 'error', message: 'The slot data is invalid.' };
    }
    return { state: 'ready', data };
  });
}

export function useSlots(
  source: DataSlotSource,
  artifactId: string,
  names: readonly string[],
  provider: HocuspocusProvider | null,
) {
  const [slots, setSlots] = useState<ReadonlyMap<string, SlotState>>(() => new Map());
  const requests = names.map((name) => [name, slotRequest(source, artifactId, name)] as const);
  const paths = JSON.stringify(requests);
  useEffect(() => {
    const active = new Map<string, AbortController>();
    const routes = new Map(JSON.parse(paths) as [string, SlotRequest | null][]);
    async function read(name: string, request: SlotRequest | null) {
      active.get(name)?.abort();
      const controller = new AbortController();
      active.set(name, controller);
      const { signal } = controller;
      let next: SlotState;
      try {
        next =
          request === null
            ? { state: 'ready', data: { rows: [], fields: [], ...sealedSlotFreshness(undefined) } }
            : await fetchSlot(request, signal);
      } catch (error) {
        next = {
          state: 'error',
          message: error instanceof Error ? error.message : 'The slot is unavailable.',
        };
      }
      if (signal.aborted) return;
      active.delete(name);
      const key = JSON.stringify([name, request]);
      setSlots((current) => new Map(current).set(key, keepPrevious(next, current.get(key))));
    }
    function stateless({ payload }: { payload: string }) {
      const name = /^slot: ([A-Za-z0-9][A-Za-z0-9_-]{0,127}) (?:v[1-9][0-9]*|settings)$/u.exec(
        payload,
      )?.[1];
      if (name === undefined) return;
      const request = routes.get(name);
      if (request !== undefined) void read(name, request);
    }
    function refresh() {
      for (const [name, request] of routes) void read(name, request);
    }
    function synced({ state }: { state: boolean }) {
      if (state) refresh();
    }
    provider?.on('stateless', stateless);
    provider?.on('synced', synced);
    setSlots((current) => {
      const keysInUse = new Set([...routes].map((entry) => JSON.stringify(entry)));
      return new Map([...current].filter(([key]) => keysInUse.has(key)));
    });
    refresh();
    return () => {
      provider?.off('stateless', stateless);
      provider?.off('synced', synced);
      for (const controller of active.values()) controller.abort();
    };
  }, [paths, provider]);
  return new Map(requests.map((entry) => [entry[0], slots.get(JSON.stringify(entry))]));
}
