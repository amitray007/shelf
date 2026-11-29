import { Document } from '@hocuspocus/server';
import { LIVE_LIMITS } from '@shelf/contracts';
import { type LiveRepositories, ShelfCoreError } from '@shelf/core';
import { expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { commitYjsUpdate, loadRoom } from '../src/live/engines/yjs/journal.js';

const artifactId = 'art_0123456789abcdefghijkl';

async function setup(source: Y.Doc) {
  const document = new Document(artifactId);
  const append = vi.fn<LiveRepositories['append']>();
  const repositories = {
    readState: async () => ({
      state: {
        artifactId,
        epoch: 1,
        committedSequence: 0,
        compactedThroughSequence: 0,
        updatedAt: new Date(),
        state: Y.encodeStateAsUpdate(source),
      },
      tail: [],
    }),
    getSettings: async () => ({
      artifactId,
      epoch: 1,
      editMode: 'open',
      liveType: 'doc',
      engineVersion: '1',
    }),
    append,
    async transaction<T>(_id: string, work: (repo: LiveRepositories) => Promise<T>): Promise<T> {
      return work(repositories as unknown as LiveRepositories);
    },
    beginOperation: vi.fn(),
  } satisfies Partial<LiveRepositories>;
  const options = {
    repositories,
    updates: { async onCommittedUpdate() {} },
    async recordUpdate() {},
    track: <T>(work: Promise<T>) => work,
    invalidate: vi.fn(),
  };
  const room = await loadRoom(document, artifactId, options);
  append.mockImplementation(async () => room.sequence + 1);
  const signal = new AbortController().signal;
  return {
    document,
    append,
    commit: (bytes: Uint8Array) => commitYjsUpdate(room, 'editor', bytes, options, signal, true),
  };
}

function nextUpdate(document: Y.Doc, edit: () => void): Uint8Array {
  const before = Y.encodeStateVector(document);
  edit();
  return Y.encodeStateAsUpdate(document, before);
}

it('avoids whole-state encodes for successive small edits to a 5 MiB room', async () => {
  const client = new Y.Doc();
  const text = new Y.XmlText('x'.repeat(5 * 1024 * 1024));
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [text]);
  client.getXmlFragment('default').insert(0, [paragraph]);
  const { document, commit } = await setup(client);
  const encode = vi.spyOn(Y.UpdateEncoderV1.prototype, 'writeString');
  try {
    await expect(
      commit(nextUpdate(client, () => client.getText('edit').insert(0, 'x'))),
    ).resolves.toBe(1);
    const edits = Array.from({ length: 10 }, (_, index) =>
      nextUpdate(client, () => client.getText('edit').insert(index + 1, 'x')),
    );
    encode.mockClear();
    for (const [index, bytes] of edits.entries()) {
      await expect(commit(bytes)).resolves.toBe(index + 2);
    }
    expect(document.getText('edit').toString()).toBe('xxxxxxxxxxx');
    expect(encode.mock.calls.filter(([value]) => value.length > 1024 * 1024)).toHaveLength(0);
  } finally {
    encode.mockRestore();
    client.destroy();
    document.destroy();
  }
});

it('checks exact size before an update can cross the room limit', async () => {
  const client = new Y.Doc();
  client.getText('padding').insert(0, 'x'.repeat(LIVE_LIMITS.stateBytes - 128));
  const { document, commit, append } = await setup(client);
  try {
    const small = nextUpdate(client, () => client.getText('edit').insert(0, 'ok'));
    await expect(commit(small)).resolves.toBe(1);
    const tooLarge = nextUpdate(client, () => client.getText('edit').insert(2, 'x'.repeat(128)));
    await expect(commit(tooLarge)).rejects.toThrow('The live state exceeds 10 MiB.');
    expect(append).toHaveBeenCalledOnce();
    expect(document.getText('edit').toString()).toBe('ok');
  } finally {
    client.destroy();
    document.destroy();
  }
});

it('discards staged changes after the write transaction rejects validation', async () => {
  const client = new Y.Doc();
  const { document, commit, append } = await setup(client);
  try {
    append.mockRejectedValueOnce(
      new ShelfCoreError('INVALID_REQUEST', 'The slot changed.', { retryable: false }),
    );
    const rejected = nextUpdate(client, () => client.getMap('edit').set('rejected', true));
    await expect(commit(rejected)).rejects.toThrow('The slot changed.');
    const dependent = nextUpdate(client, () => client.getMap('edit').set('dependent', true));
    await expect(commit(dependent)).rejects.toThrow('missing dependencies');
    const fresh = new Y.Doc();
    try {
      fresh.getMap('edit').set('accepted', true);
      await expect(commit(Y.encodeStateAsUpdate(fresh))).resolves.toBe(1);
      expect(document.getMap('edit').toJSON()).toEqual({ accepted: true });
    } finally {
      fresh.destroy();
    }
  } finally {
    client.destroy();
    document.destroy();
  }
});
