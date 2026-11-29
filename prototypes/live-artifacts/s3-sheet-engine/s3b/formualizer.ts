import init, { Workbook } from 'formualizer';
import { initializeBinary } from 's3b-formualizer-binary';
import type { Open } from './run.ts';

export const open: Open = async (readWasm) => {
  await initializeBinary(await readWasm('formualizer.wasm'));
  await init();
  return () => {
    const workbook = new Workbook();
    workbook.addSheet('Sheet1');
    const sheet = workbook.sheet('Sheet1');
    return {
      load(rows) {
        const values: [number, number, number][] = [];
        for (const [row, col, input] of rows) {
          if (!input.startsWith('=')) values.push([row, col, Number(input)]);
        }
        workbook.setCells('Sheet1', values);
        for (const [row, col, input] of rows) {
          if (input.startsWith('=')) workbook.setFormula('Sheet1', row, col, input);
        }
      },
      full: () => workbook.evaluateAll(),
      edit(row, col, input) {
        if (input.startsWith('=')) workbook.setFormula('Sheet1', row, col, input);
        else workbook.setValue('Sheet1', row, col, Number(input));
        workbook.evaluateAll();
      },
      value: (row, col) => sheet.getValue(row, col),
      close() {
        sheet.free();
        workbook.free();
      },
    };
  };
};
