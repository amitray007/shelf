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

export type SlotState = { state: 'ready'; data: SlotData } | { state: 'error'; message: string };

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
    async function read(name: string, path: string) {
      active.get(name)?.abort();
      const controller = new AbortController();
      active.set(name, controller);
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
      active.delete(name);
      setSlots((current) => new Map(current).set(name, next));
    }
    function stateless({ payload }: { payload: string }) {
      const name = /^slot: ([A-Za-z0-9][A-Za-z0-9_-]{0,127}) v[1-9][0-9]*$/u.exec(payload)?.[1];
      if (name === undefined) return;
      const path = routes.get(name);
      if (path !== undefined) void read(name, path);
    }
    provider?.on('stateless', stateless);
    for (const [name, path] of routes) void read(name, path);
    return () => {
      provider?.off('stateless', stateless);
      for (const controller of active.values()) controller.abort();
    };
  }, [paths, provider]);
  return slots;
}
