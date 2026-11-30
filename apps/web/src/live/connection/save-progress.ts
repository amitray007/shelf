import type { LiveSaveProgress } from '../live-viewer.js';

export function createLiveSaveTracker(saveIds = false) {
  let lastSent = 0;
  let lastEdit = 0;
  let savedThrough = 0;
  let persistedThrough: number | null = null;

  return {
    sent(edit: boolean) {
      lastSent += 1;
      if (edit) lastEdit = lastSent;
      return lastSent;
    },
    saved(payload: string) {
      const match = /^saved: (\d+)(?:\/(\d+))?$/u.exec(payload);
      if (match === null || saveIds !== (match[2] !== undefined)) return false;
      const sequence = Number(match[1]);
      const id = saveIds ? Number(match[2]) : savedThrough + 1;
      if (
        !Number.isSafeInteger(sequence) ||
        (!saveIds && sequence < (persistedThrough ?? 0)) ||
        !Number.isSafeInteger(id) ||
        id <= savedThrough ||
        id > lastSent
      )
        return false;
      savedThrough = id;
      persistedThrough = Math.max(persistedThrough ?? 0, sequence);
      return true;
    },
    progress(hasQueuedEdit = false): LiveSaveProgress {
      return {
        editedThrough:
          hasQueuedEdit || lastEdit > savedThrough ? (persistedThrough ?? 0) + 1 : null,
        persistedThrough,
      };
    },
  };
}
