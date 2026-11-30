import { Document } from '@hocuspocus/server';
import { LIVE_LIMITS } from '@shelf/contracts';
import { type LiveMemberAuthority, type LiveRepositories, ShelfCoreError } from '@shelf/core';
import { liveDocField, liveImageAssets } from '@shelf/core/live/doc';
import { expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import type { RichTextImageCapture } from '../src/live/content/images.js';
import { commitYjsUpdate, type JournalOptions, loadRoom } from '../src/live/engines/yjs/journal.js';

const artifactId = 'art_0123456789abcdefghijkl';
const authority: LiveMemberAuthority = {
  kind: 'human-session',
  id: 'owner-session',
  installationId: 'installation',
  actorId: 'editor',
  async isActive() {
    return true;
  },
};

async function setup(source: Y.Doc, imageOptions: Pick<JournalOptions, 'captureImages'> = {}) {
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
    ...imageOptions,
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
    commit: (bytes: Uint8Array) => commitYjsUpdate(room, authority, bytes, options, signal),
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

it('keeps the shadow in sync with captured images and discards a rolled-back capture', async () => {
  const first = '/api/v1/revisions/rev_0123456789abcdefghijkl/preview';
  const second = '/api/v1/revisions/rev_0123456789mnopqrstuvwx/preview';
  const owned = 'a'.repeat(64);
  const retained = new Set(['first-content']);
  const committedAssets = {
    register: vi.fn(async () => retained),
    discard: vi.fn(async () => undefined),
    discardAfterFailure: vi.fn(async () => undefined),
  };
  const rolledBackAssets = {
    register: vi.fn(async () => new Set(['second-content'])),
    discard: vi.fn(async () => undefined),
    discardAfterFailure: vi.fn(async () => undefined),
  };
  const captureImages = vi.fn<RichTextImageCapture>(async (candidate, _, sources, actor) => {
    expect(actor).toBe(authority);
    const [src] = sources;
    expect(sources.size).toBe(1);
    if (src === first) {
      liveImageAssets(candidate).set(first, owned);
      return committedAssets;
    }
    expect(src).toBe(second);
    liveImageAssets(candidate).set(second, 'b'.repeat(64));
    return rolledBackAssets;
  });
  const client = new Y.Doc();
  const fresh = new Y.Doc();
  const replay = new Y.Doc();
  const { document, commit, append } = await setup(client, { captureImages });
  const insertImage = (src: string) => {
    const image = new Y.XmlElement('image');
    image.setAttribute('src', src);
    client.getXmlFragment(liveDocField).push([image]);
  };

  try {
    await expect(commit(nextUpdate(client, () => insertImage(first)))).resolves.toBe(1);
    const written = append.mock.calls.at(0)?.[0];
    if (written === undefined) throw new Error('The image update was not journaled.');
    Y.applyUpdate(replay, written.update);
    expect(liveImageAssets(replay).toJSON()).toEqual({ [first]: owned });
    expect(committedAssets.discard).toHaveBeenCalledWith(retained);

    const addParagraph = (doc: Y.Doc, text: string) => {
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText(text)]);
      doc.getXmlFragment(liveDocField).push([paragraph]);
    };
    await expect(commit(nextUpdate(client, () => addParagraph(client, 'Next edit')))).resolves.toBe(
      2,
    );
    expect(captureImages).toHaveBeenCalledTimes(1);

    append.mockRejectedValueOnce(
      new ShelfCoreError('INVALID_REQUEST', 'The write was refused.', { retryable: false }),
    );
    await expect(commit(nextUpdate(client, () => insertImage(second)))).rejects.toThrow(
      'The write was refused.',
    );
    expect(rolledBackAssets.register).toHaveBeenCalledOnce();
    expect(rolledBackAssets.discardAfterFailure).toHaveBeenCalledOnce();
    expect(rolledBackAssets.discard).not.toHaveBeenCalled();
    await expect(
      commit(nextUpdate(client, () => addParagraph(client, 'Depends on failed edit'))),
    ).rejects.toThrow('missing dependencies');
    Y.applyUpdate(fresh, Y.encodeStateAsUpdate(document));
    await expect(commit(nextUpdate(fresh, () => addParagraph(fresh, 'Fresh edit')))).resolves.toBe(
      3,
    );
    expect(liveImageAssets(document).toJSON()).toEqual({ [first]: owned });
    expect(document.getXmlFragment(liveDocField).toString()).toContain('Fresh edit');
    expect(captureImages).toHaveBeenCalledTimes(2);
  } finally {
    client.destroy();
    fresh.destroy();
    replay.destroy();
    document.destroy();
  }
});
