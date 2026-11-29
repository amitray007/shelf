import { liveSlidesSchema } from '@shelf/core/live/slides';
import type { Node } from '@tiptap/pm/model';

import { SlidePreview } from '../live/editors/slides/preview.js';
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
  snapshot,
}: {
  snapshot: Readonly<Record<string, unknown>>;
}) {
  const deck = readDeck(snapshot);
  if (deck === undefined) return <output>The sealed preview is unavailable.</output>;
  if (deck.childCount === 0) return <p>No slides yet.</p>;
  return (
    <div className="live-sealed-slides">
      {deck.children.map((slide) => (
        <div className="slides-canvas" key={String(slide.attrs.slideId)}>
          <SlidePreview node={slide} />
        </div>
      ))}
    </div>
  );
}
