import type { LiveRepositories } from '@shelf/core';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { registerSlidesExportRoute } from '../src/live/slides/export-route.js';
import { registerErrorHandler } from '../src/plugins/errors.js';

it('exports 32 MiB of slide slot data and rejects overflow before opening the next object', async () => {
  const app = Fastify();
  const doc = new Y.Doc();
  const artifactId = 'art_aaaaaaaaaaaaaaaaaaaaaa';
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
    async transaction(_artifactId: string, work: (transaction: LiveRepositories) => unknown) {
      return work(repo);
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
  registerSlidesExportRoute(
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
    expect(read.mock.calls.map(([payload]) => payload)).toMatchObject([
      { contentId: 'one' },
      { contentId: 'two' },
      { contentId: 'three' },
      { contentId: 'four' },
    ]);
  } finally {
    await app.close();
    doc.destroy();
  }
});
