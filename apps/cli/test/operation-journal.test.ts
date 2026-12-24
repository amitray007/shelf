import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { openPublishOperation, publishOperationFingerprint } from '../src/operation-journal.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'shelf-journal-'));
  roots.push(root);
  const env = { SHELF_DATA_DIR: root };
  const fingerprint = publishOperationFingerprint('operation');
  const operations = join(root, 'operations');
  return { env, fingerprint, operations, lock: join(operations, `${fingerprint}.json.lock`) };
}

describe('operation journal lock', () => {
  it('waits for a new ownerless lock and reclaims an old one', async () => {
    const { env, fingerprint, operations, lock } = await fixture();
    const journal = await openPublishOperation(env, fingerprint);
    await writeFile(lock, '');
    await expect(journal.complete()).rejects.toMatchObject({ exitCode: 6 });

    const old = new Date(Date.now() - 11_000);
    await utimes(lock, old, old);
    await journal.complete();
    expect(await readdir(operations)).toEqual([]);
  });

  it('gives concurrent callers one key and leaves no lock files', async () => {
    const { env, fingerprint, operations } = await fixture();
    const journals = await Promise.all(
      Array.from({ length: 12 }, () => openPublishOperation(env, fingerprint)),
    );
    expect(new Set(journals.map(({ record }) => record.publishIdempotencyKey)).size).toBe(1);
    expect(await readdir(operations)).toEqual([`${fingerprint}.json`]);
  });
});
