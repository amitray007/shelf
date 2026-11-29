import init, { Model } from '@ironcalc/wasm';
import type { Open } from './run.ts';

export const open: Open = async (readWasm) => {
  await init({ module_or_path: await readWasm('iron.wasm') });
  return () => {
    const model = new Model('S3b', 'en', 'UTC', 'en');
    return {
      load(rows) {
        model.pauseEvaluation();
        for (const [row, col, input] of rows) model.setUserInput(0, row, col, input);
      },
      full() {
        model.resumeEvaluation();
        model.evaluate();
      },
      edit(row, col, input) {
        model.setUserInput(0, row, col, input);
        model.evaluate();
      },
      value: (row, col) => model.getFormattedCellValue(0, row, col),
      close: () => model.free(),
    };
  };
};
