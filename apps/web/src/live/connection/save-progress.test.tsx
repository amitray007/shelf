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
});
