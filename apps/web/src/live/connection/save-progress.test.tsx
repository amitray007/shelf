import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { SaveState } from '../live-viewer.js';
import { createLiveSaveTracker } from './save-progress.js';

describe('live save indicator', () => {
  it('waits for the ordered persistence markers for both local updates', () => {
    const tracker = createLiveSaveTracker();
    const label = () =>
      renderToStaticMarkup(<SaveState connection="connected" save={tracker.progress()} />);
    expect(label()).toContain('Connected');

    tracker.sent(false);
    tracker.sent(true);
    tracker.sent(true);
    expect(label()).toContain('Saving…');
    tracker.saved('synced');
    expect(label()).toContain('Saving…');
    tracker.saved('saved: 12');
    tracker.saved('saved: 21');
    expect(label()).toContain('Saving…');
    tracker.saved('saved: 19');
    expect(label()).toContain('Saving…');
    tracker.saved('saved: 22');
    expect(label()).toContain('Saved');
    expect(tracker.progress().persistedThrough).toBe(22);
  });

  it('shows Offline even when the last update was saved', () => {
    const tracker = createLiveSaveTracker();
    tracker.sent(true);
    tracker.saved('saved: 41');
    expect(
      renderToStaticMarkup(<SaveState connection="offline" save={tracker.progress()} />),
    ).toContain('Offline');
  });

  it('clears earlier edits when a later save ID is acknowledged first', () => {
    const tracker = createLiveSaveTracker(true);
    expect(tracker.sent(false)).toBe(1);
    expect(tracker.sent(true)).toBe(2);
    expect(tracker.sent(true)).toBe(3);
    expect(tracker.saved('saved: 19/2')).toBe(true);
    expect(tracker.progress()).toEqual({ editedThrough: 20, persistedThrough: 19 });
    expect(tracker.saved('saved: 20')).toBe(false);
    expect(tracker.saved('saved: 20/4')).toBe(false);
    expect(tracker.saved('saved: 20/3')).toBe(true);
    expect(tracker.saved('saved: 18/1')).toBe(false);
    expect(tracker.progress()).toEqual({ editedThrough: null, persistedThrough: 20 });
  });
});
