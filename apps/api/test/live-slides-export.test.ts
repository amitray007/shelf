import { once } from 'node:events';

import type { LiveRepositories, LiveSlotReadRepositories } from '@shelf/core';
import type { LiveSlotRow } from '@shelf/contracts';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { fromBufferPromise } from 'yauzl';
import * as Y from 'yjs';

import { registerLiveExportRoute } from '../dist/live/export-route.js';
import { registerErrorHandler } from '../src/plugins/errors.js';

const artifactId = 'art_aaaaaaaaaaaaaaaaaaaaaa';

function chartFixture(
  rows: LiveSlotRow[],
  count: number,
  facet?: 'column',
  authorize: Parameters<typeof registerLiveExportRoute>[3] = async () => ({
    signal: new AbortController().signal,
  }),
) {
  const doc = new Y.Doc();
  const slide = new Y.XmlElement('slide');
  doc.getXmlFragment('default').push([slide]);
  for (let i = 0; i < count; i++) {
    const chart = new Y.XmlElement<Record<string, string | object>>('chart');
    chart.setAttribute('slot', 'income');
    chart.setAttribute('spec', {
      mark: 'point',
      encoding: {
        x: { field: 'amount', type: 'quantitative' },
        ...(facet ? { [facet]: { field: 'region', type: 'nominal' } } : {}),
      },
    });
    slide.push([chart]);
  }
  const settings = {
    artifactId,
    epoch: 1,
    liveType: 'slides',
    editMode: 'open',
    engineVersion: '1',
  };
  const repo = {
    async withSlotRead<Selection, Result>(
      select: (snapshot: LiveSlotReadRepositories) => Promise<Selection>,
      consume: (selection: Selection) => Promise<Result>,
    ) {
      return consume(await select(repo));
    },
    async getSettings() {
      return settings;
    },
    async readState() {
      return {
        state: {
          ...settings,
          state: Y.encodeStateAsUpdate(doc),
          committedSequence: 0,
          compactedThroughSequence: 0,
        },
        tail: [],
      };
    },
    async getSlot() {
      return { schema: { properties: { amount: {}, region: {} } } };
    },
    async readSlotVersion() {
      return { payload: { inlineRows: rows }, rowCount: rows.length };
    },
  } as LiveRepositories;
  const app = Fastify();
  registerErrorHandler(app);
  registerLiveExportRoute(app, { contentReader: { read: vi.fn() } }, () => repo, authorize);
  const path = `/api/v1/live/artifacts/${artifactId}/export`;
  return {
    app,
    path,
    exportDeck: (format: string) => app.inject(`${path}?format=${format}`),
    async close() {
      await app.close();
      doc.destroy();
    },
  };
}

it('keeps export capacity when a client disconnects during authorization', async () => {
  let pending:
    | { client: AbortController; authorizeDone: PromiseWithResolvers<undefined> }
    | undefined;
  const fixture = chartFixture([], 0, undefined, async (_request, reply) => {
    if (pending !== undefined) {
      const { client, authorizeDone } = pending;
      const closed = once(reply.raw, 'close');
      client.abort();
      await closed;
      authorizeDone.resolve(undefined);
    }
    return { signal: new AbortController().signal };
  });
  try {
    const origin = await fixture.app.listen({ host: '127.0.0.1', port: 0 });
    for (let index = 0; index < 2; index++) {
      pending = {
        client: new AbortController(),
        authorizeDone: Promise.withResolvers<undefined>(),
      };
      await Promise.all([
        expect(
          fetch(`${origin}${fixture.path}?format=html`, { signal: pending.client.signal }),
        ).rejects.toHaveProperty('name', 'AbortError'),
        pending.authorizeDone.promise,
      ]);
    }
    pending = undefined;
    expect((await fixture.exportDeck('html')).statusCode).toBe(200);
  } finally {
    await fixture.close();
  }
});

it.each(['html', 'pptx'])('rejects high-cardinality facets before rendering %s', async (format) => {
  const fixture = chartFixture(
    Array.from({ length: 600 }, (_, amount) => ({ amount, region: `region-${amount}` })),
    1,
    'column',
  );
  try {
    await fixture.app.ready();
    const start = performance.now();
    const response = await fixture.exportDeck(format);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST', message: expect.stringContaining('50 facet cells') },
    });
    expect(performance.now() - start).toBeLessThan(250);
  } finally {
    await fixture.close();
  }
});

it.each(['html', 'pptx'])(
  'charges repeated chart slots against the %s deck row budget',
  async (format) => {
    const fixture = chartFixture(
      Array.from({ length: 4_500 }, (_, amount) => ({ amount })),
      6,
    );
    try {
      const response = await fixture.exportDeck(format);
      expect(response.statusCode).toBe(413);
      expect(response.json()).toMatchObject({
        error: {
          code: 'LIVE_STATE_TOO_LARGE',
          message: expect.stringContaining('25,000 chart rows'),
        },
      });
    } finally {
      await fixture.close();
    }
  },
);

it('rejects a non-faceted chart over its row budget', async () => {
  const fixture = chartFixture(
    Array.from({ length: 5_001 }, (_, amount) => ({ amount })),
    1,
  );
  try {
    const response = await fixture.exportDeck('pptx');
    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({
      error: { code: 'LIVE_STATE_TOO_LARGE', message: expect.stringContaining('5,000 rows') },
    });
  } finally {
    await fixture.close();
  }
});

it('exports a normal chart deck in both formats while the event loop stays responsive', async () => {
  const empty = chartFixture([], 0);
  try {
    for (const format of ['html', 'pptx'])
      expect((await empty.exportDeck(format)).statusCode).toBe(200);
  } finally {
    await empty.close();
  }
  const fixture = chartFixture(
    Array.from({ length: 1_000 }, (_, amount) => ({ amount })),
    4,
  );
  await fixture.app.ready();
  const exportWithHeartbeat = async (format: string) => {
    const gaps: number[] = [];
    let last = performance.now();
    const heartbeat = setInterval(() => {
      const now = performance.now();
      gaps.push(now - last);
      last = now;
    }, 10);
    try {
      const response = await fixture.exportDeck(format);
      const maxGap = Math.max(...gaps, performance.now() - last);
      expect(gaps.length, `${format} heartbeat ticks`).toBeGreaterThan(5);
      expect(maxGap, `${format} largest 10 ms heartbeat gap: ${maxGap.toFixed(1)} ms`).toBeLessThan(
        350,
      );
      return response;
    } finally {
      clearInterval(heartbeat);
    }
  };
  try {
    const html = await exportWithHeartbeat('html');
    expect(html.statusCode).toBe(200);
    expect(html.body.match(/data:image\/png;base64,/gu)).toHaveLength(4);
    const pptx = await exportWithHeartbeat('pptx');
    expect(pptx.statusCode).toBe(200);
    const zip = await fromBufferPromise(pptx.rawPayload);
    const images = [];
    for await (const { fileName } of zip.eachEntry())
      if (/^ppt\/media\/.+\.png$/u.test(fileName)) images.push(fileName);
    expect(images).toHaveLength(4);
  } finally {
    await fixture.close();
  }
}, 20_000);

it('exports 32 MiB of slide slot data and rejects overflow before opening the next object', async () => {
  const app = Fastify();
  const doc = new Y.Doc();
  const settings = {
    artifactId,
    epoch: 1,
    liveType: 'slides',
    editMode: 'open',
    engineVersion: '1',
  };
  const slide = new Y.XmlElement('slide');
  doc.getXmlFragment('default').push([slide]);
  function addChart(slot: string) {
    const chart = new Y.XmlElement('chart');
    chart.setAttribute('slot', slot);
    slide.push([chart]);
  }
  for (const slot of ['one', 'two', 'three', 'four']) addChart(slot);
  const repo = {
    async withSlotRead<Selection, Result>(
      select: (snapshot: LiveSlotReadRepositories) => Promise<Selection>,
      consume: (selection: Selection) => Promise<Result>,
    ) {
      return consume(await select(repo));
    },
    async getSettings() {
      return settings;
    },
    async readState() {
      return {
        state: {
          ...settings,
          state: Y.encodeStateAsUpdate(doc),
          committedSequence: 0,
          compactedThroughSequence: 0,
        },
        tail: [],
      };
    },
    async getSlot() {
      return { schema: {} };
    },
    async readSlotVersion({ slotName }: { slotName: string }) {
      return {
        payload: { contentId: slotName, byteCount: 8 * 1024 * 1024, contentHash: 'fixture' },
      };
    },
  } as LiveRepositories;
  const read = vi.fn(async function* ({ byteCount }: { byteCount: number }) {
    const before = Buffer.from('[{"padding":"');
    const after = Buffer.from('"}]');
    yield before;
    yield Buffer.alloc(byteCount - before.length - after.length, 'x');
    yield after;
  });
  registerErrorHandler(app);
  registerLiveExportRoute(
    app,
    { contentReader: { read } },
    () => repo,
    async () => ({
      signal: new AbortController().signal,
    }),
  );
  const url = `/api/v1/live/artifacts/${artifactId}/export?format=html`;
  try {
    expect((await app.inject(url)).statusCode).toBe(200);
    expect(read).toHaveBeenCalledTimes(4);
    read.mockClear();
    addChart('overflow');
    const result = await app.inject(url);
    expect(result.json()).toMatchObject({ error: { code: 'LIVE_STATE_TOO_LARGE' } });
    expect(read).not.toHaveBeenCalled();
  } finally {
    await app.close();
    doc.destroy();
  }
});
