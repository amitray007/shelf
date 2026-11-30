import { LinkButton } from '@cloudflare/kumo/components/button';
import { liveSlidesSchema, slideChartSlots } from '@shelf/core/live/slides';
import type { Node } from '@tiptap/pm/model';
import { useLayoutEffect, useMemo, useRef } from 'react';

import type { SealedDataSource } from '../live/editor-module.js';
import { useSealedSlotSource } from '../live/editors/data/slot-data.js';
import { SlideSlots, useSlideSlots } from '../live/editors/slides/chart.js';
import { slideExportUrl, SlidePreview } from '../live/editors/slides/preview.js';
import { reflectSlideInHash, slideIdFromHash } from '../live/slide-fragment.js';
import { liveViewKey, readViewState, viewStateWriter } from '../live/view-state.js';
import '../live/editors/doc/editor.css';
import '../live/editors/slides/editor.css';

function readDeck(snapshot: Readonly<Record<string, unknown>>): Node | undefined {
  try {
    const doc = liveSlidesSchema().nodeFromJSON(snapshot);
    doc.check();
    if (doc.type === doc.type.schema.topNodeType) return doc;
  } catch {
    return undefined;
  }
  return undefined;
}

export default function LiveSlidesPreview({
  artifactId,
  revisionId,
  snapshot,
  source,
}: {
  artifactId: string;
  revisionId: string;
  source: SealedDataSource;
  snapshot: Readonly<Record<string, unknown>>;
}) {
  const deck = useMemo(() => readDeck(snapshot), [snapshot]);
  const preview = useRef<HTMLDivElement>(null);
  const viewKey = liveViewKey(artifactId, 'slides', `sealed:${revisionId}`);
  useLayoutEffect(() => {
    const content = preview.current;
    const stage = content?.closest<HTMLElement>('.live-artifact-preview');
    if (!deck?.childCount || !content || !stage) return;
    const slides = [...content.querySelectorAll<HTMLElement>('[data-slide-id]')];
    const writer = viewStateWriter<string>(viewKey);

    function showSlide(id: unknown) {
      if (!stage) return;
      const slide = slides.find(({ dataset }) => dataset.slideId === id);
      const top = slide
        ? stage.scrollTop + slide.getBoundingClientRect().top - stage.getBoundingClientRect().top
        : 0;
      stage.scrollTo({ top, behavior: 'instant' });
    }

    const hash = slideIdFromHash(window.location.hash);
    showSlide(hash ?? readViewState(viewKey));
    let top = stage.scrollTop;
    function scroll() {
      if (!stage || top === stage.scrollTop) return;
      top = stage.scrollTop;
      const middle = stage.getBoundingClientRect().top + stage.clientHeight / 2;
      const id = (
        slides.findLast((slide) => slide.getBoundingClientRect().top <= middle) ?? slides[0]
      )?.dataset.slideId;
      if (id !== undefined) {
        writer.save(id);
        reflectSlideInHash(id);
      }
    }
    function onHashChange() {
      showSlide(slideIdFromHash(window.location.hash));
      if (stage) top = stage.scrollTop;
    }
    stage.addEventListener('scroll', scroll, { passive: true });
    window.addEventListener('hashchange', onHashChange);
    return () => {
      stage.removeEventListener('scroll', scroll);
      window.removeEventListener('hashchange', onHashChange);
      writer.dispose();
    };
  }, [deck, viewKey]);
  const slotSource = useSealedSlotSource(source);
  const slots = useSlideSlots(
    slotSource,
    artifactId,
    slideChartSlots(Array.isArray(snapshot.content) ? snapshot.content : []),
    null,
  );
  if (deck === undefined) return <output>The sealed preview is unavailable.</output>;
  if (deck.childCount === 0) return <p>No slides yet.</p>;
  return (
    <SlideSlots.Provider value={slots}>
      <div className="live-sealed-slides" ref={preview}>
        <div>
          <LinkButton
            size="sm"
            variant="secondary"
            href={slideExportUrl(artifactId, 'html', revisionId)}
            download
          >
            Export HTML
          </LinkButton>
        </div>
        {deck.children.map((slide) => (
          <div
            className="slides-canvas"
            data-slide-id={String(slide.attrs.slideId)}
            key={String(slide.attrs.slideId)}
          >
            <SlidePreview node={slide} />
          </div>
        ))}
      </div>
    </SlideSlots.Provider>
  );
}
