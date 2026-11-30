import { useEffect, useState } from 'react';

import { loadFolderEntryBytes } from './api.js';

export function useSealedJson<T>(revisionId: string, path: string) {
  const [result, setResult] = useState<T | null>();
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const bytes = await loadFolderEntryBytes(revisionId, path, controller.signal);
      const snapshot = JSON.parse(new TextDecoder().decode(bytes)) as T;
      if (!controller.signal.aborted) setResult(snapshot);
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setResult(null);
    });
    return () => controller.abort();
  }, [path, revisionId]);
  return result;
}
