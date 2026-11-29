import type { LiveSlotRow } from '@shelf/contracts';
import type { LiveRepositories, LiveSlotReadRepositories } from '@shelf/core';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { registerLiveExportRoute } from '../src/live/export-route.js';
import { registerErrorHandler } from '../src/plugins/errors.js';

const artifactId = 'art_aaaaaaaaaaaaaaaaaaaaaa';

it.each(['slot bytes', 'table cells', 'repeated chart text'] as const)(
  'rejects DOCX exports above the %s budget',
  async (budget) => {
    const doc = new Y.Doc();
    const fields = Array.from({ length: budget === 'table cells' ? 11 : 1 }, (_, index) => ({
      field: `field${index}`,
      type: 'nominal',
    }));
    const slotNames = budget === 'slot bytes' ? ['one', 'two', 'three', 'four'] : ['one'];
    const charts =
      budget === 'repeated chart text' ? Array.from({ length: 5 }, () => 'one') : slotNames;
    for (const slot of charts) {
      const chart = new Y.XmlElement<Record<string, string | object>>('chart');
      chart.setAttribute('slot', slot);
      chart.setAttribute('spec', { mark: 'bar', encoding: { tooltip: fields } });
      doc.getXmlFragment('default').push([chart]);
    }
    const rows: LiveSlotRow[] =
      budget === 'table cells'
        ? Array.from({ length: 10_000 }, () => ({}))
        : [{ field0: 'é'.repeat(3_500_000) }];
    const settings = {
      artifactId,
      epoch: 1,
      liveType: 'doc',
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
        return { schema: {} };
      },
      async readSlotVersion({ slotName }: { slotName: string }) {
        const payload =
          budget === 'table cells'
            ? { inlineRows: rows }
            : {
                contentId: slotName,
                byteCount: budget === 'slot bytes' ? 8_500_000 : 7_000_015,
                contentHash: 'fixture',
              };
        return { payload, rowCount: rows.length };
      },
    } as LiveRepositories;
    const read = vi.fn(async function* () {
      yield Buffer.from(JSON.stringify(rows));
    });
    const app = Fastify();
    registerErrorHandler(app);
    registerLiveExportRoute(
      app,
      { contentReader: { read } },
      () => repo,
      async () => ({
        signal: new AbortController().signal,
      }),
    );
    try {
      const response = await app.inject(`/api/v1/live/artifacts/${artifactId}/export?format=docx`);
      expect(response.statusCode).toBe(413);
      expect(response.json()).toMatchObject({
        error: {
          code: 'LIVE_STATE_TOO_LARGE',
          message: expect.stringContaining(budget === 'table cells' ? '100,000 cells' : '32 MiB'),
        },
      });
      expect(read).toHaveBeenCalledTimes(budget === 'repeated chart text' ? 1 : 0);
    } finally {
      await app.close();
      doc.destroy();
    }
  },
);
