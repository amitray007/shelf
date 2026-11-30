import { useEffect, useRef, useState } from 'react';

import { reflectSlideInHash, slideIdFromHash } from '../../slide-fragment.js';
import { readViewState, viewStateWriter } from '../../view-state.js';

export function useSlideView<T extends { id: string }>(viewKey: string, slides: readonly T[]) {
  const [selection, setSelection] = useState(() => {
    const saved = readViewState(viewKey);
    return slideIdFromHash(window.location.hash) ?? (typeof saved === 'string' ? saved : undefined);
  });
  const selected = slides.find(({ id }) => id === selection) ?? slides[0];
  const selectedId = selected?.id;
  const writer = useRef<ReturnType<typeof viewStateWriter<string>>>(null);
  useEffect(() => {
    const state = viewStateWriter<string>(viewKey);
    writer.current = state;
    function onHashChange() {
      setSelection(slideIdFromHash(window.location.hash));
    }
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
      writer.current = null;
      state.dispose();
    };
  }, [viewKey]);

  useEffect(() => {
    if (selection === undefined || selectedId === undefined) return;
    writer.current?.save(selectedId);
    reflectSlideInHash(selectedId);
  }, [selection, selectedId]);

  return { selected, select: setSelection };
}
