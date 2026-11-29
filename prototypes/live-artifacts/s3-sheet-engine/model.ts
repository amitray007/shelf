import * as Y from 'yjs';
export class Cells {
  rows: Y.Array<string>; columns: Y.Array<string>; cells: Y.Map<string>;
  doc: Y.Doc;
  constructor(doc = new Y.Doc()) { this.doc=doc; this.rows=doc.getArray('rows'); this.columns=doc.getArray('columns'); this.cells=doc.getMap('cells'); }
  set(row: string, col: string, input: string) { this.cells.set(JSON.stringify([row,col]), input); }
  get(row: string, col: string) { return this.rows.toArray().includes(row) && this.columns.toArray().includes(col) ? this.cells.get(JSON.stringify([row,col])) : undefined; }
}
