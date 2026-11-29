import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  type JSONContent,
  SlideChartNode,
  slideRecord,
  validateSlideChart,
} from '@shelf/core/live/slides';
import { type NodeViewProps, NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

import type { LiveSyncSource } from '../../editor-module.js';
import Chart from '../data/chart.js';
import {
  dataSharePath,
  type DataShareSource,
  type SlotState,
  useSlots,
} from '../data/slot-data.js';

export const ActiveChartSlide = createContext<string | undefined>(undefined);

export const SlideSlots = createContext<ReadonlyMap<string, SlotState | undefined>>(new Map());

export function useSlideSlots(
  source: LiveSyncSource | undefined,
  artifactId: string,
  names: string[],
  provider: HocuspocusProvider | null,
) {
  return useSlots(
    source ?? { kind: 'member' },
    artifactId,
    source ? [...new Set(names)].sort() : [],
    provider,
  );
}

export function SlideChart({ attrs }: { attrs: Record<string, unknown> }) {
  const slots = useContext(SlideSlots);
  const slot = typeof attrs.slot === 'string' ? slots.get(attrs.slot) : undefined;
  const spec = slideRecord(attrs.spec);
  if (slot?.state === 'error') return <output>{slot.message}</output>;
  if (!slot) return <output>Chart · {String(attrs.slot ?? '')}</output>;
  if (!spec || !validateSlideChart(spec, new Set(slot.data.fields))) {
    if (slot.data.rows.length === 0) return <output>No chart data yet.</output>;
    return <output>The chart specification is invalid.</output>;
  }
  return <Chart spec={spec} rows={slot.data.rows} />;
}

function ChartNodeView({ editor, getPos, node }: NodeViewProps) {
  const selectedId = useContext(ActiveChartSlide);
  const pos = getPos();
  const parent = typeof pos === 'number' ? editor.state.doc.resolve(pos) : undefined;
  const visible = parent && parent.depth > 0 && parent.node(1).attrs.slideId === selectedId;
  return (
    <NodeViewWrapper as="figure" className="shelf-slide-chart" contentEditable={false}>
      {visible && <SlideChart attrs={node.attrs} />}
    </NodeViewWrapper>
  );
}

export const SlideChartExtension = SlideChartNode.extend({
  addNodeView() {
    return ReactNodeViewRenderer(ChartNodeView);
  },
});

export function PinnedDeck({
  source,
  validate,
  render,
}: {
  source: DataShareSource;
  validate(value: unknown): JSONContent | undefined;
  render(deck: JSONContent): ReactNode;
}) {
  const path = `${dataSharePath(source)}/slides`;
  const [result, setResult] = useState<{ path: string; deck: JSONContent | undefined }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      let deck: JSONContent | undefined;
      try {
        const response = await fetch(path, {
          credentials: 'same-origin',
          cache: 'no-store',
          signal,
        });
        if (response.ok) deck = validate(await response.json());
      } catch {
        // The unavailable state below also covers an interrupted response body.
      }
      if (!signal.aborted) setResult({ path, deck });
    }
    void load();
    return () => controller.abort();
  }, [path, validate]);
  if (result?.path !== path) return <output>Loading deck…</output>;
  return result.deck ? render(result.deck) : <output>The sealed deck is unavailable.</output>;
}
