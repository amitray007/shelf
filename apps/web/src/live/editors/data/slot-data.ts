import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { LiveSlotRow } from '@shelf/contracts';
import { useEffect, useState } from 'react';

import type { LiveSyncSource, SealedDataSource } from '../../editor-module.js';

export interface SlotData {
  version: number | null;
  createdAt: string | null;
  fields: string[];
  rows: LiveSlotRow[];
}

interface SealedSlot {
  slotName: string;
  path: string;
  version: number;
  createdAt?: string;
}

export type DataSlotSource = LiveSyncSource | (SealedDataSource & { slots: readonly SealedSlot[] });

export function useSealedSlotSource(
  source: SealedDataSource | undefined,
): Extract<DataSlotSource, { kind: 'sealed' }> | undefined {
  const path = source?.entryUrl('slots.json');
  const [index, setIndex] = useState<{ path: string; slots: readonly SealedSlot[] }>();
  useEffect(() => {
    if (path === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load(url: string) {
      try {
        const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal });
        if (!response.ok) throw new Error('Slot index unavailable.');
        const slots = (await response.json()) as SealedSlot[];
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

type SlotRequest = { path: string; sealed?: SealedSlot };

function slotRequest(source: DataSlotSource, artifactId: string, name: string): SlotRequest | null {
  if (source.kind !== 'sealed') return { path: slotPath(source, artifactId, name) };
  const slot = source.slots.find(({ slotName }) => slotName === name);
  return slot ? { path: source.entryUrl(slot.path), sealed: slot } : null;
}

export async function readSealedSlotRows(path: string, signal: AbortSignal): Promise<LiveSlotRow[]> {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal });
  if (!response.ok) throw new Error('The slot is missing or unavailable.');
  const rows = (await response.json()) as LiveSlotRow[];
  if (!Array.isArray(rows)) throw new Error('The slot data is invalid.');
  return rows;
}

async function fetchSlot({ path, sealed }: SlotRequest, signal: AbortSignal): Promise<SlotState> {
  if (sealed !== undefined) {
    const rows = await readSealedSlotRows(path, signal);
    return {
      state: 'ready',
      data: {
        rows,
        fields: [...new Set(rows.flatMap(Object.keys))],
        version: sealed.version,
        createdAt: sealed.createdAt ?? null,
      },
    };
  }
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal });
  if (!response.ok) return { state: 'error', message: 'The slot is missing or unavailable.' };
  const data = (await response.json()) as SlotData;
  if (!Array.isArray(data.rows) || !Array.isArray(data.fields)) {
    return { state: 'error', message: 'The slot data is invalid.' };
  }
  return { state: 'ready', data };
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
            ? { state: 'error', message: 'The slot is missing or unavailable.' }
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
      const name = /^slot: ([A-Za-z0-9][A-Za-z0-9_-]{0,127}) v[1-9][0-9]*$/u.exec(payload)?.[1];
      if (name === undefined) return;
      const request = routes.get(name);
      if (request !== undefined) void read(name, request);
    }
    provider?.on('stateless', stateless);
    setSlots((current) => {
      const keysInUse = new Set([...routes].map((entry) => JSON.stringify(entry)));
      return new Map([...current].filter(([key]) => keysInUse.has(key)));
    });
    for (const [name, request] of routes) void read(name, request);
    return () => {
      provider?.off('stateless', stateless);
      for (const controller of active.values()) controller.abort();
    };
  }, [paths, provider]);
  return new Map(requests.map((entry) => [entry[0], slots.get(JSON.stringify(entry))]));
}
