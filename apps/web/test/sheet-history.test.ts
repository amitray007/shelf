import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type HistoryHost, SheetHistory } from '../src/components/sheet/sheet-history.js';

interface Entry {
  state: unknown;
  href: string;
}

/** A browser tab with a router in it. Traversals arrive later, as they do in a browser. */
function tab(
  entries: Entry[] = [{ state: { idx: 0, key: 'list' }, href: '/list' }],
  /** When the browser works out where a step leads: when it is asked for, or when it is made. */
  targets: 'call' | 'delivery' = 'delivery',
  latency = 5,
) {
  let index = entries.length - 1;
  const routed: string[] = [];
  const entry = () => entries[index] as Entry;
  const go = (delta: number, delay = 5) => {
    const fixed = targets === 'call' ? index + delta : undefined;
    setTimeout(() => {
      const target = fixed ?? index + delta;
      if (target < 0 || target >= entries.length) return;
      index = target;
      if (!sheets.traversed()) routed.push(entry().href);
    }, delay);
  };
  const push = (state: unknown, href = entry().href) => {
    entries.splice(index + 1, entries.length, { state, href });
    index += 1;
  };
  const host: HistoryHost = {
    state: () => entry().state,
    href: () => entry().href,
    push: (state) => push(state),
    replace: (state, href) => {
      entries[index] = { state, href };
    },
    go: (delta) => go(delta, latency),
    wait: (run, milliseconds) => void setTimeout(run, milliseconds),
  };
  const sheets = new SheetHistory(host);
  const idx = () => (entry().state as { idx: number }).idx;
  return {
    sheets,
    routed,
    entries,
    href: () => entry().href,
    index: () => index,
    back: () => {
      go(-1);
      vi.advanceTimersByTime(400);
    },
    /** What the router does for a link and for a change in place. */
    follow: (href: string) => {
      push({ idx: idx() + 1, key: href }, href);
      sheets.moved();
    },
    change: (href: string) => {
      host.replace({ idx: idx(), key: href }, href);
      sheets.moved();
    },
    /** Opens a sheet that closes when it is asked, unless it is busy. */
    sheet: (busy = () => false) => {
      const close = vi.fn(() => {
        if (!busy()) release();
      });
      const release = sheets.add(close);
      vi.advanceTimersByTime(100);
      return { close, release };
    },
  };
}

const later = () => vi.advanceTimersByTime(1000);

describe('sheets in the browser history', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    return () => vi.useRealTimers();
  });

  it('closes the sheet on back and keeps the page, unseen by the router', () => {
    const phone = tab();
    phone.follow('/artifact');
    const { close } = phone.sheet();
    expect(phone.index()).toBe(2);
    phone.back();
    expect(close).toHaveBeenCalledOnce();
    expect([phone.href(), phone.index(), phone.routed]).toEqual(['/artifact', 1, []]);
    phone.back();
    expect([phone.href(), phone.routed]).toEqual(['/list', ['/list']]);
  });

  it('closes a sheet opened from a sheet first', () => {
    const phone = tab();
    const below = phone.sheet();
    const front = phone.sheet();
    phone.back();
    expect(front.close).toHaveBeenCalledOnce();
    expect(below.close).not.toHaveBeenCalled();
    phone.back();
    expect(below.close).toHaveBeenCalledOnce();
    expect(phone.index()).toBe(0);
  });

  it('leaves no entry behind when the sheet closes another way', () => {
    const phone = tab();
    phone.follow('/artifact');
    phone.sheet().release();
    later();
    expect([phone.index(), phone.routed]).toEqual([1, []]);
    phone.back();
    expect(phone.href()).toBe('/list');
  });

  it('hands the entry of a menu to the dialog it opens', () => {
    const phone = tab();
    const menu = phone.sheet();
    menu.release();
    const dialog = phone.sheet();
    later();
    expect(phone.entries).toHaveLength(2);
    phone.back();
    expect(dialog.close).toHaveBeenCalledOnce();
    expect(phone.index()).toBe(0);
  });

  it('returns past the sheet after a link inside it opened a page', () => {
    const phone = tab();
    const { release } = phone.sheet();
    phone.follow('/artifact');
    release();
    later();
    expect(phone.href()).toBe('/artifact');
    phone.back();
    later();
    expect([phone.href(), phone.index(), phone.routed]).toEqual(['/list', 0, ['/list']]);
  });

  it.each(['call', 'delivery'] as const)(
    'keeps the new page when a link lands while the sheet is leaving, with targets set at %s',
    (targets) => {
      const phone = tab(undefined, targets);
      phone.sheet().release();
      vi.advanceTimersByTime(52);
      phone.follow('/artifact');
      later();
      expect([phone.href(), phone.routed]).toEqual(['/artifact', []]);
    },
  );

  it('steps back once when the browser is slow', () => {
    const phone = tab(undefined, 'delivery', 2000);
    phone.follow('/artifact');
    phone.sheet().release();
    vi.advanceTimersByTime(8000);
    expect([phone.index(), phone.routed]).toEqual([1, []]);
  });

  it('keeps a change made in place under the sheet', () => {
    const phone = tab();
    phone.sheet();
    phone.change('/list?revision=2');
    phone.back();
    expect([phone.href(), phone.index(), phone.routed]).toEqual(['/list?revision=2', 0, []]);
    expect(phone.entries[0]?.state).toMatchObject({ key: '/list?revision=2' });
  });

  it('gives a busy dialog its entry back, so the next back asks again', () => {
    const phone = tab();
    phone.follow('/artifact');
    let busy = true;
    const { close } = phone.sheet(() => busy);
    phone.back();
    later();
    expect([phone.index(), phone.href()]).toEqual([2, '/artifact']);
    busy = false;
    phone.back();
    expect(close).toHaveBeenCalledTimes(2);
    expect([phone.index(), phone.href()]).toEqual([1, '/artifact']);
  });

  it('drops the entry of a sheet that was open before a reload', () => {
    const before = tab();
    before.sheet();
    const phone = tab(before.entries);
    phone.sheets.settle();
    later();
    expect([phone.index(), phone.routed]).toEqual([0, []]);
  });

  it('does not close a sheet that opens while another one leaves', () => {
    const phone = tab();
    phone.sheet().release();
    vi.advanceTimersByTime(52);
    const next = phone.sheet();
    later();
    expect(next.close).not.toHaveBeenCalled();
    expect(phone.index()).toBe(1);
  });
});
