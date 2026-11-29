import type { HocuspocusProvider } from '@hocuspocus/provider';
import { SlideChartNode, slideRecord, validateSlideChart } from '@shelf/core/live/slides';
import { type NodeViewProps, NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import { createContext, useContext } from 'react';

import Chart from '../data/chart.js';
import { type DataSlotSource, type SlotState, useSlots } from '../data/slot-data.js';

export const ActiveChartSlide = createContext<string | undefined>(undefined);

export const SlideSlots = createContext<ReadonlyMap<string, SlotState | undefined>>(new Map());

export function useSlideSlots(
  source: DataSlotSource | undefined,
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
  const slide = parent && parent.depth > 0 ? parent.node(1) : undefined;
  const inSlide = slide?.type.name === 'slide';
  const visible = !inSlide || slide.attrs.slideId === selectedId;
  return (
    <NodeViewWrapper
      as="figure"
      className={inSlide ? 'shelf-slide-chart' : 'shelf-doc-chart'}
      contentEditable={false}
    >
      {visible && <SlideChart attrs={node.attrs} />}
    </NodeViewWrapper>
  );
}

export const SlideChartExtension = SlideChartNode.extend({
  addNodeView() {
    return ReactNodeViewRenderer(ChartNodeView);
  },
});
