import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { dataMaps, applyDataOperation } from '@shelf/core/live/data';

import {
  dataEditSteps,
  parseDataOperations,
  prepareDataPlan,
  validateDataTile,
  validateDataUpdate,
} from './operations.js';

const schema = { properties: { quarter: { type: 'string' }, total: { type: 'number' } } };
const repository = {
  async getSlot({ artifactId, slotName }: { artifactId: string; slotName: string }) {
    if (slotName !== 'revenue') return undefined;
    return {
      artifactId,
      slotName,
      schema,
      mode: 'replace' as const,
      rowCap: 50,
      retainVersions: 2,
    };
  },
};
const chart = {
  type: 'chart',
  title: 'Quarterly revenue',
  slot: 'revenue',
  spec: {
    mark: 'bar',
    encoding: {
      x: { field: 'quarter', type: 'nominal' },
      y: { field: 'total', type: 'quantitative' },
    },
  },
};

describe('live dashboard model', () => {
  it('accepts a Vega-Lite chart bound to declared slot fields', async () => {
    await expect(validateDataTile(chart, 'artifact', repository)).resolves.toBeUndefined();
  });

  it.each([
    { mark: 'not a mark' },
    { mark: 'bar', data: { values: [{ total: 1 }] } },
    { mark: 'bar', layer: [{ data: { url: 'https://example.invalid' } }] },
    { mark: 'bar', encoding: { x: { field: 'undeclared' } } },
    { mark: 'bar', encoding: { x: { field: 'total.value' } } },
    { mark: 'bar', encoding: { x: { field: 'total', type: 'not a type' } } },
  ])('rejects invalid or unbound Vega-Lite specs', async (spec) => {
    await expect(
      validateDataTile({ ...chart, spec }, 'artifact', repository),
    ).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
  });

  it('rejects row data embedded in a browser update', async () => {
    const current = new Y.Doc();
    const client = new Y.Doc();
    client.getMap('rows').set('revenue', [{ total: 12 }]);
    await expect(
      validateDataUpdate(current, Y.encodeStateAsUpdate(client), 'artifact', repository),
    ).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    current.destroy();
    client.destroy();
  });

  it('merges concurrent moves of separate tiles', () => {
    const first = new Y.Doc();
    const second = new Y.Doc();
    for (const tileId of ['profit', 'sales']) {
      applyDataOperation(first, { op: 'upsertTile', tileId, tile: chart });
    }
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first));
    const profit = { x: 6, y: 1, w: 3, h: 6 };
    const sales = { x: 2, y: 2, w: 4, h: 8 };
    applyDataOperation(first, { op: 'setLayout', layout: { profit } });
    applyDataOperation(second, { op: 'setLayout', layout: { sales } });
    Y.applyUpdate(first, Y.encodeStateAsUpdate(second));
    expect(dataMaps(first).layout.toJSON()).toEqual({ profit, sales });
    first.destroy();
    second.destroy();
  });

  it('rejects a changed target after planning while accepting unrelated tile edits', async () => {
    const planned = new Y.Doc();
    const current = new Y.Doc();
    const edits = parseDataOperations([
      { op: 'upsertTile', tileId: 'profit', tile: chart },
      { op: 'deleteTile', tileId: 'profit' },
    ]);
    try {
      const steps = dataEditSteps(
        edits,
        await prepareDataPlan(planned, edits, 'artifact', repository),
      );
      const [upsert, remove] = steps;
      applyDataOperation(current, { op: 'upsertTile', tileId: 'sales', tile: chart });
      expect(upsert?.matches(current)).toBe(true);
      upsert?.apply(current);
      expect(remove?.matches(current)).toBe(true);
      applyDataOperation(current, {
        op: 'upsertTile',
        tileId: 'profit',
        tile: { ...chart, title: 'Updated by collaborator' },
      });
      expect(remove?.matches(current)).toBe(false);
    } finally {
      planned.destroy();
      current.destroy();
    }
  });
});
