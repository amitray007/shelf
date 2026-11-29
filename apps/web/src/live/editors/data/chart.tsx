import type { LiveSlotRow } from '@shelf/contracts';
import { useEffect, useRef, useState } from 'react';
import embed, { type VisualizationSpec } from 'vega-embed';

import { readShelfDesignTokens, vegaLiteConfig } from '../../../design/tokens.js';

export default function Chart({
  spec,
  rows,
}: {
  spec: Record<string, unknown>;
  rows: LiveSlotRow[];
}) {
  const container = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    const parent = container.current;
    if (parent === null) return;
    const stage = parent.appendChild(document.createElement('div'));
    stage.className = 'data-chart-stage';
    let cancelled = false;
    let finalize: (() => void) | undefined;
    const deny = async (): Promise<never> => {
      throw new Error('Chart resources must come from the slot.');
    };
    void embed(
      stage,
      {
        ...spec,
        // Vega observes this stage through the container-size signals.
        width: 'container',
        height: 'container',
        autosize: { type: 'fit', contains: 'padding', resize: true },
        data: { values: structuredClone(rows) },
      } as VisualizationSpec,
      {
        mode: 'vega-lite',
        actions: false,
        ast: true,
        defaultStyle: false,
        tooltip: false,
        renderer: 'svg',
        config: vegaLiteConfig(readShelfDesignTokens()),
        loader: { load: deny, sanitize: deny, http: deny, file: deny },
      },
    )
      .then((result) => {
        if (cancelled) result.finalize();
        else {
          finalize = result.finalize;
          setError(false);
        }
        return undefined;
      })
      .catch(() => {
        if (!cancelled) setError(true);
      });
    return () => {
      cancelled = true;
      finalize?.();
      stage.remove();
    };
  }, [rows, spec]);
  return (
    <>
      {error && <output>The chart specification or slot data is invalid.</output>}
      <div className="data-chart" hidden={error} ref={container} />
    </>
  );
}
