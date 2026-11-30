import type { LiveEditorProps, LiveType } from './editor-module.js';

const prefix = 'shelf:live-view:v1:';
const limit = 200;
const writeInterval = 500;

export type LiveViewContext =
  | 'working'
  | `sealed:${string}`
  | `share:${'public' | 'protected'}:${string}:${'working' | `sealed:${string}`}`;

export function liveViewKey(
  artifactId: string,
  type: LiveType,
  context: LiveViewContext = 'working',
): string {
  return `${prefix}${encodeURIComponent(artifactId)}:${type}:${context}`;
}

export function editorViewKey(
  props: Pick<LiveEditorProps, 'artifactId' | 'liveType' | 'viewContext' | 'sync'>,
): string {
  const { artifactId, liveType, sync, viewContext } = props;
  const context =
    sync?.kind === 'protected'
      ? (`share:protected:${sync.shareId}:working` as const)
      : sync?.kind === 'public'
        ? (`share:public:${sync.selector}:working` as const)
        : 'working';
  return liveViewKey(artifactId, liveType, viewContext ?? context);
}

function storage(): Storage {
  return window.localStorage;
}

function record(raw: string | null): { savedAt?: number; state?: unknown } | undefined {
  try {
    const value: unknown = JSON.parse(raw ?? 'null');
    if (
      value !== null &&
      typeof value === 'object' &&
      'state' in value &&
      'savedAt' in value &&
      typeof value.savedAt === 'number'
    ) {
      return { savedAt: value.savedAt, state: value.state };
    }
  } catch {
    // Stale or corrupt values have no saved view.
  }
  return undefined;
}

export function readViewState(key: string, getStorage = storage): unknown {
  try {
    if (key.startsWith(prefix)) return record(getStorage().getItem(key))?.state;
  } catch {
    // The editor still works when the browser blocks storage.
  }
  return undefined;
}

function prune(target: Storage, newKey: string): void {
  const entries: { key: string; savedAt: number }[] = [];
  for (let index = 0; index < target.length; index++) {
    const key = target.key(index);
    if (key?.startsWith(prefix) && key !== newKey) {
      const savedAt = record(target.getItem(key))?.savedAt;
      entries.push({ key, savedAt: Number.isFinite(savedAt) ? (savedAt ?? 0) : 0 });
    }
  }
  entries.sort((a, b) => b.savedAt - a.savedAt);
  for (const { key } of entries.slice(limit - 1)) target.removeItem(key);
}

export function viewStateWriter<T>(
  key: string,
  getStorage = storage,
  events: EventTarget = window,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: T | undefined;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (pending === undefined) return;
    const state = pending;
    pending = undefined;
    try {
      const target = getStorage();
      // Recheck on insertion in case another tab evicted this view.
      if (target.getItem(key) === null) prune(target, key);
      target.setItem(key, JSON.stringify({ savedAt: Date.now(), state }));
    } catch {
      // Storage can be blocked, full, or unavailable in this browser.
    }
  }

  events.addEventListener('pagehide', flush);
  return {
    save(state: T) {
      pending = state;
      timer ??= setTimeout(flush, writeInterval);
    },
    dispose() {
      events.removeEventListener('pagehide', flush);
      flush();
    },
  };
}

export interface ScrollPosition {
  top: number;
  left: number;
}

export function scrollPosition(value: unknown): ScrollPosition | undefined {
  if (
    value !== null &&
    typeof value === 'object' &&
    'top' in value &&
    'left' in value &&
    typeof value.top === 'number' &&
    typeof value.left === 'number' &&
    Number.isFinite(value.top) &&
    Number.isFinite(value.left) &&
    value.top >= 0
  ) {
    return { top: value.top, left: value.left };
  }
  return undefined;
}
