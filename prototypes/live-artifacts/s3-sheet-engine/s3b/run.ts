import { workbook } from '../workbook.ts';
import { cases } from '../probe-cases.ts';

type Cell = [number, number, string];
type Sheet = {
  load(rows: Cell[]): void;
  full(): void | Promise<void>;
  edit(row: number, col: number, input: string): void | Promise<void>;
  value(row: number, col: number): unknown;
  close(): void;
};
export type Open = (readWasm: (name: string) => Promise<Uint8Array>) => Promise<() => Sheet>;

export async function measure(make: () => Sheet, count: number, verifyOutputs = true) {
  const rows = [...workbook()].slice(0, count);
  const lastRow = count / 100;
  const sheet = make();
  try {
    let start = performance.now();
    sheet.load(rows);
    const load = performance.now() - start;
    start = performance.now();
    await sheet.full();
    const full = performance.now() - start;
    const before = String(sheet.value(lastRow, 1));
    const sample = verifyOutputs ? rows.filter(([, col, input]) => col > 1 && input.startsWith('='))
      .map(([row, col]) => String(sheet.value(row, col))) : [];
    start = performance.now();
    await sheet.edit(1, 1, '10');
    const edit = performance.now() - start;
    const after = String(sheet.value(lastRow, 1));
    return { load, full, edit, before, after, sample, close: () => sheet.close() };
  } catch (error) {
    sheet.close();
    throw error;
  }
}

export async function probe(make: () => Sheet) {
  const inputs: Cell[] = [
    [1, 1, '1'], [2, 1, '2'], [3, 1, '3'], [1, 2, '10'],
    [2, 2, '20'], [3, 2, '30'], [1, 3, '3'], [2, 3, '30'],
  ];
  const results = [];
  for (const [name, expr, expected] of cases) {
    const sheet = make();
    try {
      sheet.load([...inputs, [5, 1, '=' + expr]]);
      await sheet.full();
      const actual = String(sheet.value(5, 1)).replace(/^true$/, 'TRUE').replace(/^false$/, 'FALSE');
      results.push({ name, expected, actual, pass: actual === expected });
    } catch (error) {
      results.push({ name, expected, actual: String(error), pass: false });
    } finally {
      sheet.close();
    }
  }
  return results;
}
