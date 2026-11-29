/* oxlint-disable unicorn/require-post-message-target-origin -- A worker message has a dedicated recipient. */
import init, { Model } from '@ironcalc/wasm';
import { ironCalcEngine, runSheetWork } from '@shelf/core/live/sheets/engine';
import type { EngineCell } from '@shelf/core/live/sheets';

const ready = init();
self.addEventListener(
  'message',
  (event: MessageEvent<{ version: number; inputs: EngineCell[] }>) => {
    const { version, inputs } = event.data;
    const calculate = async () => {
      try {
        await ready;
        const values = runSheetWork(ironCalcEngine(Model), { kind: 'evaluate', inputs });
        self.postMessage({ version, values });
      } catch {
        self.postMessage({ version, error: 'Calculation is unavailable.' });
      }
    };
    void calculate();
  },
);
