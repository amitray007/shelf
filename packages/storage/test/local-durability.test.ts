import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';

const directorySync = vi.hoisted(() => ({
  entries: [] as string[][],
  failure: undefined as string | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    async open(...args: Parameters<typeof actual.open>) {
      const handle = await actual.open(...args);
      const path = String(args[0]);
      if (path.endsWith('objects')) {
        handle.sync = async () => {
          directorySync.entries.push(await actual.readdir(path));
          if (directorySync.failure !== undefined)
            throw Object.assign(new Error('sync failed'), { code: directorySync.failure });
        };
      }
      return handle;
    },
  };
});

const { LocalContentStorage } = await import('../src/index.js');

beforeEach(() => {
  directorySync.entries = [];
  directorySync.failure = undefined;
});

async function sealFile() {
  const root = await mkdtemp(join(tmpdir(), 'shelf-durable-'));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const storage = new LocalContentStorage({ root });
  const bytes = Buffer.from('durable');
  const staged = await storage.stage(
    (async function* content() {
      yield bytes;
    })(),
    {},
  );
  const sealed = await storage.seal(staged, {
    byteCount: bytes.length,
    contentHash: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  });
  return { root, sealed };
}

it('syncs the objects directory after adding a sealed file', async () => {
  const { sealed } = await sealFile();
  expect(directorySync.entries).toEqual([[sealed.contentId]]);
});

it('seals where the platform cannot sync a directory', async () => {
  directorySync.failure = 'EPERM';
  const { root, sealed } = await sealFile();
  await expect(readdir(join(root, 'objects'))).resolves.toEqual([sealed.contentId]);
});

it('does not report a file as sealed when the directory sync fails', async () => {
  directorySync.failure = 'EIO';
  await expect(sealFile()).rejects.toMatchObject({ code: 'EIO' });
});
