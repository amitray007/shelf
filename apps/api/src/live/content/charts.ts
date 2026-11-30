import { isDeepStrictEqual } from 'node:util';

import type { LiveSlotRepository } from '@shelf/core';
import { slotFields } from '@shelf/core/live/data';
import { validateSlideChart } from '@shelf/core/live/slides';
import { type Doc, XmlElement } from 'yjs';

import { invalidSlot } from '../slots.js';

interface ChartReference {
  slot: unknown;
  spec: unknown;
}

function charts(doc: Doc, field: string): ChartReference[] {
  const found: ChartReference[] = [];
  const pending = [doc.getXmlFragment(field)];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined) break;
    if (node instanceof XmlElement && node.nodeName === 'chart') {
      const { slot, spec } = node.getAttributes();
      found.push({ slot, spec });
    }
    for (const child of node.toArray()) {
      if (child instanceof XmlElement) pending.push(child);
    }
  }
  return found;
}

export function changedCharts(previous: Doc, candidate: Doc, field: string): ChartReference[] {
  const next = charts(candidate, field);
  return next.length === 0 || isDeepStrictEqual(next, charts(previous, field)) ? [] : next;
}

export async function validateChartReferences(
  references: readonly ChartReference[],
  artifactId: string,
  repository: Pick<LiveSlotRepository, 'getSlot'>,
): Promise<void> {
  const fieldsBySlot = new Map<string, ReadonlySet<string> | undefined>();
  for (const { slot, spec } of references) {
    if (typeof slot === 'string' && !fieldsBySlot.has(slot)) {
      const declaration = await repository.getSlot({ artifactId, slotName: slot });
      fieldsBySlot.set(
        slot,
        declaration === undefined ? undefined : slotFields(declaration.schema),
      );
    }
    const fields = typeof slot === 'string' ? fieldsBySlot.get(slot) : undefined;
    if (fields === undefined || !validateSlideChart(spec, fields))
      throw invalidSlot('The chart is invalid.', 'chart', 'must use fields from a declared slot');
  }
}
