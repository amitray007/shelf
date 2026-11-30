import { afterEach, describe, expect, it, vi } from 'vitest';

import { editorViewKey, liveViewKey, readViewState, viewStateWriter } from './view-state.js';

function setup() {
  const values = new Map<string, string>();
  const target = {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => values.delete(key),
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
  };
  const events = new EventTarget();
  return { target, events, storage: () => target };
}

describe('personal live view storage', () => {
  afterEach(() => vi.useRealTimers());

  it('keys artifacts, types, revisions and each share independently', () => {
    const context = { artifactId: 'art:a', liveType: 'slides' } as const;
    const keys = [
      editorViewKey(context),
      liveViewKey('art:b', 'slides'),
      liveViewKey('art:a', 'doc'),
      editorViewKey({ ...context, viewContext: 'sealed:rev_a' }),
      editorViewKey({ ...context, viewContext: 'sealed:rev_b' }),
      editorViewKey({ ...context, sync: { kind: 'protected', shareId: 'shr_a' } }),
      editorViewKey({ ...context, sync: { kind: 'public', selector: 'abc' } }),
      editorViewKey({ ...context, viewContext: 'share:public:abc:sealed:rev_a' }),
    ];
    expect(keys[0]).toBe('shelf:live-view:v1:art%3Aa:slides:working');
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('coalesces writes, then flushes the latest value on pagehide and disposal', () => {
    vi.useFakeTimers();
    const { target, events, storage } = setup();
    const key = liveViewKey('art_a', 'board');
    const writer = viewStateWriter<number>(key, storage, events);
    writer.save(1);
    vi.advanceTimersByTime(250);
    writer.save(2);
    vi.advanceTimersByTime(249);
    expect(target.setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(target.setItem).toHaveBeenCalledTimes(1);
    expect(readViewState(key, storage)).toBe(2);
    writer.save(3);
    events.dispatchEvent(new Event('pagehide'));
    expect(readViewState(key, storage)).toBe(3);
    writer.save(4);
    writer.dispose();
    expect(readViewState(key, storage)).toBe(4);
    vi.runAllTimers();
    expect(target.setItem).toHaveBeenCalledTimes(3);
  });

  it('evicts the oldest views while preserving other storage', () => {
    vi.useFakeTimers();
    const { target, events, storage } = setup();
    target.setItem('unrelated', 'keep');
    for (let index = 0; index < 201; index++) {
      vi.setSystemTime(index);
      const writer = viewStateWriter(liveViewKey(`art_${index}`, 'board'), storage, events);
      writer.save(index);
      writer.dispose();
    }
    expect(target.length).toBe(201);
    expect(readViewState(liveViewKey('art_0', 'board'), storage)).toBeUndefined();
    expect(readViewState(liveViewKey('art_1', 'board'), storage)).toBe(1);
    expect(readViewState(liveViewKey('art_200', 'board'), storage)).toBe(200);
    expect(target.getItem('unrelated')).toBe('keep');
  });

  it('ignores empty, corrupt, differently versioned, or blocked storage', () => {
    const { target, events, storage } = setup();
    const key = liveViewKey('art_a', 'board');
    const old = key.replace(':v1:', ':v0:');
    target.setItem(old, JSON.stringify({ savedAt: 0, state: 'old' }));
    expect(readViewState(key, storage)).toBeUndefined();
    expect(readViewState(old, storage)).toBeUndefined();
    target.setItem(key, '{');
    expect(readViewState(key, storage)).toBeUndefined();
    const blocked = () => {
      throw new DOMException('Storage blocked', 'SecurityError');
    };
    expect(readViewState(key, blocked)).toBeUndefined();
    const writer = viewStateWriter(key, blocked, events);
    writer.save('ignored');
    expect(() => writer.dispose()).not.toThrow();
    target.setItem.mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    const full = viewStateWriter(key, storage, events);
    full.save('ignored');
    expect(() => full.dispose()).not.toThrow();
  });
});
