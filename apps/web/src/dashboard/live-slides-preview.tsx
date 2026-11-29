import { LinkButton } from '@cloudflare/kumo/components/button';
import { liveSlidesSchema, slideChartSlots } from '@shelf/core/live/slides';
import type { Node } from '@tiptap/pm/model';

import type { SealedDataSource } from '../live/editor-module.js';
import { useSealedSlotSource } from '../live/editors/data/slot-data.js';
import { SlideSlots, useSlideSlots } from '../live/editors/slides/chart.js';
import { slideExportUrl, SlidePreview } from '../live/editors/slides/preview.js';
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
  const deck = readDeck(snapshot);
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
      <div className="live-sealed-slides">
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
          <div className="slides-canvas" key={String(slide.attrs.slideId)}>
            <SlidePreview node={slide} />
          </div>
        ))}
      </div>
    </SlideSlots.Provider>
  );
}
