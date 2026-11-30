import { type RefObject, useLayoutEffect } from 'react';

import {
  readViewState,
  type ScrollPosition,
  scrollPosition,
  viewStateWriter,
} from './view-state.js';

export function useViewScroll(
  content: RefObject<HTMLElement | null>,
  key: string,
  ready = true,
): void {
  useLayoutEffect(() => {
    const body = content.current;
    const stage = body?.closest<HTMLElement>('.live-stage, .live-artifact-preview');
    if (!ready || !body || !stage) return;
    const saved = scrollPosition(readViewState(key));
    if (!saved) stage.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    const writer = viewStateWriter<ScrollPosition>(key);
    let applied = { top: stage.scrollTop, left: stage.scrollLeft };
    const observer = new ResizeObserver(restore);

    function restore() {
      if (!saved || !stage) return;
      stage.scrollTo({ ...saved, behavior: 'instant' });
      applied = { top: stage.scrollTop, left: stage.scrollLeft };
      if (Math.abs(applied.top - saved.top) < 1 && Math.abs(applied.left - saved.left) < 1) {
        observer.disconnect();
      }
    }

    function onScroll() {
      if (!stage) return;
      const next = { top: stage.scrollTop, left: stage.scrollLeft };
      if (next.top === applied.top && next.left === applied.left) return;
      observer.disconnect();
      applied = next;
      writer.save(next);
    }

    if (saved) {
      // Images and chart layout can increase the scroll range after the first render.
      observer.observe(body);
      observer.observe(stage);
      restore();
    }
    stage.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      observer.disconnect();
      stage.removeEventListener('scroll', onScroll);
      writer.dispose();
    };
  }, [content, key, ready]);
}
