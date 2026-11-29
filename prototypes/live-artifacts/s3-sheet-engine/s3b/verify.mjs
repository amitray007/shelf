import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { createSession } from 'xlcalc';
import { readXlsx, writeXlsx } from 'xlcalc/xlsx';
import { Cells } from '../model.ts';

const a = new Cells();
a.rows.push(['row']);
a.columns.push(['input', 'left', 'right', 'join']);
a.set('row', 'input', '1');
a.set('row', 'join', '=B1+C1');
const b = new Cells();
Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc));
a.set('row', 'left', '=A1+1');
b.set('row', 'right', '=A1+2');
const aUpdate = Y.encodeStateAsUpdate(a.doc);
Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc));
Y.applyUpdate(b.doc, aUpdate);

for (const replica of [a, b]) {
  const cells = Object.fromEntries(replica.columns.toArray().map((col, i) => {
    const input = replica.get('row', col);
    assert.ok(input);
    return [String.fromCharCode(65 + i) + '1', input.startsWith('=')
      ? { formula: input.slice(1) }
      : { value: Number(input) }];
  }));
  const session = createSession({ sheets: [{ name: 'Sheet1', cells }] });
  assert.equal(session.getCell('Sheet1', 'D1').value, 5);
  session.setCells([{ sheet: 'Sheet1', cell: 'A1', input: { value: 2 } }]);
  assert.equal(session.getCell('Sheet1', 'D1').value, 7);
  const written = await writeXlsx(session.getSnapshot());
  const imported = await readXlsx(written.data);
  assert.deepEqual([...written.issues, ...imported.issues], []);
  assert.equal(imported.book.sheets[0].cells.D1.formula, 'B1+C1');
  assert.equal(imported.cached.sheets[0].cells.D1.value, 7);
  assert.equal(createSession(imported.book).getCell('Sheet1', 'D1').value, 7);
  assert.equal(replica.get('row', 'join'), '=B1+C1');
  replica.doc.destroy();
}
console.log('xlcalc: two merged Yjs replicas, diamond recalculation, and XLSX round trip passed');
