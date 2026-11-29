import { createSession } from 'xlcalc';
import type { Open } from './run.ts';

function address(row: number, col: number) {
  let name = '';
  while (col > 0) {
    col--;
    name = String.fromCharCode(65 + col % 26) + name;
    col = Math.floor(col / 26);
  }
  return name + row;
}

function cell(input: string) {
  return input.startsWith('=') ? { formula: input.slice(1) } : { value: Number(input) };
}

export const open: Open = async () => () => {
  const cells: Record<string, ReturnType<typeof cell>> = {};
  let session: ReturnType<typeof createSession>;
  return {
    load(rows) {
      for (const [row, col, input] of rows) cells[address(row, col)] = cell(input);
    },
    full() {
      session = createSession({ sheets: [{ name: 'Sheet1', cells }] });
    },
    edit(row, col, input) {
      session.setCells([{ sheet: 'Sheet1', cell: address(row, col), input: cell(input) }]);
    },
    value: (row, col) => session.getCell('Sheet1', address(row, col))?.value,
    close() {},
  };
};
