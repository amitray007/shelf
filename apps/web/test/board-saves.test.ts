import { expect, it, vi } from 'vitest';

import { trackBoardSaves } from '../src/live/connection/board.js';

it.each([false, true])(
  'reconciles stale pending clocks when reconnecting (replay: %s)',
  (replay) => {
    const change = vi.fn();
    const tracker = trackBoardSaves(change);
    tracker.saved({ type: 'board-room', roomId: 'room', sequence: 0, documentClock: 0 });
    tracker.localEdit();
    tracker.sent(1);
    tracker.disconnected();
    expect(tracker.lostEdits()).toBe(true);

    if (replay) tracker.sent(2);
    tracker.saved({ type: 'board-room', roomId: 'room', sequence: 1, documentClock: 1 });
    expect(change).toHaveBeenLastCalledWith({
      save: { editedThrough: replay ? 2 : null, persistedThrough: 1 },
      lostEdits: replay,
    });

    if (replay) {
      tracker.receive({ type: 'push_result', clientClock: 2, serverClock: 2, action: 'commit' });
      tracker.saved({ type: 'saved', sequence: 2, documentClock: 2 });
      expect(change).toHaveBeenLastCalledWith({
        save: { editedThrough: null, persistedThrough: 2 },
        lostEdits: false,
      });
    }
  },
);
