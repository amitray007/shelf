import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { LiveSlotRow } from '@shelf/contracts';
import { useEffect, useState } from 'react';

import type { LiveSyncSource } from '../../editor-module.js';

export interface SlotData {
  version: number | null;
  createdAt: string | null;
  fields: string[];
  rows: LiveSlotRow[];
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

async function fetchSlot(path: string, signal: AbortSignal): Promise<SlotState> {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal });
  if (!response.ok) return { state: 'error', message: 'The slot is missing or unavailable.' };
  const data = (await response.json()) as SlotData;
  if (!Array.isArray(data.rows) || !Array.isArray(data.fields)) {
    return { state: 'error', message: 'The slot data is invalid.' };
  }
  return { state: 'ready', data };
}

export function useSlots(
  source: LiveSyncSource,
  artifactId: string,
  names: readonly string[],
  provider: HocuspocusProvider | null,
) {
  const [slots, setSlots] = useState<ReadonlyMap<string, SlotState>>(() => new Map());
  const paths = JSON.stringify(names.map((name) => [name, slotPath(source, artifactId, name)]));
  useEffect(() => {
    const active = new Map<string, AbortController>();
    const routes = new Map<string, string>(JSON.parse(paths) as [string, string][]);
    async function read(path: string) {
      active.get(path)?.abort();
      const controller = new AbortController();
      active.set(path, controller);
      const { signal } = controller;
      let next: SlotState;
      try {
        next = await fetchSlot(path, signal);
      } catch (error) {
        next = {
          state: 'error',
          message: error instanceof Error ? error.message : 'The slot is unavailable.',
        };
      }
      if (signal.aborted) return;
      active.delete(path);
      setSlots((current) => new Map(current).set(path, keepPrevious(next, current.get(path))));
    }
    function stateless({ payload }: { payload: string }) {
      const name = /^slot: ([A-Za-z0-9][A-Za-z0-9_-]{0,127}) v[1-9][0-9]*$/u.exec(payload)?.[1];
      if (name === undefined) return;
      const path = routes.get(name);
      if (path !== undefined) void read(path);
    }
    provider?.on('stateless', stateless);
    setSlots((current) => {
      const pathsInUse = new Set(routes.values());
      return new Map([...current].filter(([path]) => pathsInUse.has(path)));
    });
    for (const path of routes.values()) void read(path);
    return () => {
      provider?.off('stateless', stateless);
      for (const controller of active.values()) controller.abort();
    };
  }, [paths, provider]);
  return new Map(names.map((name) => [name, slots.get(slotPath(source, artifactId, name))]));
}
