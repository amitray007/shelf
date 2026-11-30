import type { LiveSaveProgress } from '../live-viewer.js';

export function createLiveSaveTracker() {
  const outstanding: boolean[] = [];
  let edits = 0;
  let persistedThrough: number | null = null;

  return {
    sent(edit: boolean) {
      outstanding.push(edit);
      if (edit) edits += 1;
    },
    saved(payload: string) {
      if (!/^saved: \d+$/u.test(payload)) return false;
      const sequence = Number(payload.slice(7));
      if (!Number.isSafeInteger(sequence) || sequence < (persistedThrough ?? 0)) return false;
      const edit = outstanding.shift();
      if (edit === undefined) return false;
      if (edit) edits -= 1;
      persistedThrough = sequence;
      return true;
    },
    progress(): LiveSaveProgress {
      return {
        editedThrough: edits > 0 ? (persistedThrough ?? 0) + 1 : null,
        persistedThrough,
      };
    },
  };
}
