import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runCli } from '../src/index.js';

const origin = 'https://shelf.example';
const workspaceId = 'workspace-demo';
const artifactId = 'art_0123456789abcdefghijkl';
const base = `${origin}/api/v1/live/artifacts`;
const common = { apiVersion: 'v1', artifactId };
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function temporaryDir() {
  const directory = await mkdtemp(join(tmpdir(), 'shelf-live-cli-'));
  directories.push(directory);
  return directory;
}

async function run(fetch: typeof globalThis.fetch, args: string[], dataDirectory?: string) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(['node', 'shelf', 'live', ...args, '--url', origin], {
    env: { SHELF_TOKEN: 'token-secret', SHELF_DATA_DIR: dataDirectory },
    fetch,
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

describe('shelf live', () => {
  it('creates a live artifact and prints one JSON document', async () => {
    const payload = { workspaceId, liveType: 'data', title: 'Report', description: 'Revenue' };
    const result = {
      ...common,
      workspaceId,
      kind: 'live',
      liveType: 'data',
      editMode: 'open',
      epoch: 1,
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json(result, { status: 201 }));
    expect(
      await run(fetch, [
        'create',
        '--workspace',
        workspaceId,
        '--type',
        'data',
        '--title',
        'Report',
        '--description',
        'Revenue',
      ]),
    ).toEqual({
      code: 0,
      stdout: `${JSON.stringify(result)}\n`,
      stderr: '',
    });
    expect(fetch).toHaveBeenCalledWith(
      new URL(base),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify(payload),
      }),
    );
  });

  it.each([
    ['lock', 'locked'],
    ['unlock', 'open'],
  ])('%s sends the proper edit mode', async (command, editMode) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ ...common, editMode }));
    expect((await run(fetch, [command, '--artifact', artifactId])).code).toBe(0);
    expect(fetch).toHaveBeenCalledWith(
      new URL(`${base}/${artifactId}/edit-mode`),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ editMode }),
      }),
    );
  });

  it('puts slot declarations and passes through the validation envelope', async () => {
    const schema = { type: 'object' };
    const path = join(await temporaryDir(), 'schema.json');
    await writeFile(path, JSON.stringify(schema));
    const server = {
      error: {
        code: 'INVALID_REQUEST',
        message: 'Invalid token-secret entry.',
        retryable: false,
        requestId: 'test',
      },
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json(server, { status: 400 }));
    const result = await run(fetch, [
      'slots',
      'set',
      '--artifact',
      artifactId,
      '--slot',
      'revenue',
      '--schema',
      path,
      '--mode',
      'replace',
    ]);
    expect(result.code).toBe(5);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toEqual({
      error: { ...server.error, message: 'Invalid [REDACTED] entry.' },
    });
    expect(fetch).toHaveBeenCalledWith(
      new URL(`${base}/${artifactId}/slots/revenue`),
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ schema, mode: 'replace' }),
      }),
    );
  });

  it('reuses the generated push key after an interrupted request, with a new key after success', async () => {
    const directory = await temporaryDir();
    const path = join(directory, 'rows.json');
    const rows = [{ count: 3 }];
    await writeFile(path, JSON.stringify(rows));
    const bodies: { idempotencyKey: string; rows: unknown }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, request) => {
      expect(String(url)).toBe(`${base}/${artifactId}/slots/revenue/versions`);
      bodies.push(JSON.parse(String(request?.body)));
      if (bodies.length === 1) throw new Error('interrupted');
      return Response.json({
        ...common,
        slotName: 'revenue',
        version: bodies.length - 1,
        rowCount: 1,
        replayed: bodies.length === 2,
      });
    });
    const args = ['push', '--artifact', artifactId, '--slot', 'revenue', '--file', path];
    const first = await run(fetch, args, directory);
    expect(first).toMatchObject({ code: 6, stdout: '' });
    expect(JSON.parse(first.stderr)).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', retryable: true },
    });
    expect((await run(fetch, args, directory)).code).toBe(0);
    expect((await run(fetch, args, directory)).code).toBe(0);
    expect(bodies[0]).toEqual({ idempotencyKey: expect.any(String), rows });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]?.idempotencyKey).not.toEqual(bodies[0]?.idempotencyKey);
  });
});
