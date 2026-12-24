import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runCli } from '../src/index.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const revision = {
  kind: 'file',
  revisionId: 'rev_BBBBBBBBBBBBBBBBBBBBBB',
  revisionNumber: 2,
  originalFileName: 'CHANGELOG.md',
  mediaType: 'text/markdown',
  contentHash: `sha256:${'b'.repeat(64)}`,
  byteCount: 24,
  fileCount: 1,
  createdAt: '2026-08-17T12:01:00.000Z',
  provenance: {
    classification: 'direct-publish',
    observed: { actorId: 'actor-publisher', operation: 'file.publish' },
  },
  publisherMetadata: { source: 'agent' },
  paths: {
    revision: '/api/v1/revisions/rev_BBBBBBBBBBBBBBBBBBBBBB',
    content: '/api/v1/revisions/rev_BBBBBBBBBBBBBBBBBBBBBB/content',
  },
};

const artifact = {
  apiVersion: 'v1',
  workspaceId: 'workspace-main',
  artifactId: 'art_AAAAAAAAAAAAAAAAAAAAAA',
  kind: 'file',
  name: 'Release notes',
  createdAt: '2026-08-17T12:00:00.000Z',
  updatedAt: '2026-08-17T12:01:00.000Z',
  retention: { mode: 'automatic', trashAt: '2026-09-16T12:01:00.000Z' },
  latestRevision: revision,
  paths: {
    artifact: '/api/v1/artifacts/art_AAAAAAAAAAAAAAAAAAAAAA',
    revisions: '/api/v1/artifacts/art_AAAAAAAAAAAAAAAAAAAAAA/revisions',
  },
};

const recoveryResult = {
  apiVersion: 'v1',
  artifact,
  recoveryShare: {
    apiVersion: 'v1',
    workspaceId: artifact.workspaceId,
    artifactId: artifact.artifactId,
    shareId: `shr_${'d'.repeat(22)}`,
    visibility: 'unlisted',
    accessType: 'protected',
    commentPolicy: 'off',
    target: { mode: 'latest' },
    createdAt: '2026-08-18T12:00:00.000Z',
    expiresAt: '2026-08-25T12:00:00.000Z',
    maxSessions: null,
    sessionsUsed: 0,
    sessionsRemaining: null,
    revokedAt: null,
    status: 'active',
    url: `/s/shr_${'d'.repeat(22)}#${'e'.repeat(32)}`,
    requestId: 'request-recovery',
    replayed: false,
  },
};

const shareSummary = {
  ...recoveryResult.recoveryShare,
  requestId: undefined,
  replayed: undefined,
};
delete (shareSummary as { requestId?: string }).requestId;
delete (shareSummary as { replayed?: boolean }).replayed;

function capture() {
  let value = '';
  return { write: (chunk: string) => (value += chunk), value: () => value };
}

describe('shelf artifacts', () => {
  it('lists a bounded workspace page as one canonical JSON document', async () => {
    const page = { apiVersion: 'v1', items: [artifact], nextCursor: 'next-page' };
    const stdout = capture();
    const stderr = capture();
    const fetch = vi.fn(async () => Response.json(page));

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'artifacts',
        'list',
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
        '--limit',
        '10',
        '--cursor',
        'current-page',
        '--sort',
        'created',
        '--order',
        'asc',
        '--search',
        'release notes',
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout: stdout.write,
        stderr: stderr.write,
        fetch,
      },
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.value())).toEqual(page);
    expect(stderr.value()).toBe('');
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      'https://shelf.example/api/v1/workspaces/workspace-main/artifacts?limit=10&sort=created&order=asc&search=release+notes&cursor=current-page',
    );
  });

  it('rejects unsupported artifact sort values before fetching', async () => {
    const stderr = capture();
    const fetch = vi.fn();

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'artifacts',
        'list',
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
        '--sort',
        'name',
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout() {},
        stderr: stderr.write,
        fetch,
      },
    );

    expect(exitCode).toBe(2);
    expect(JSON.parse(stderr.value())).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sets artifact retention through workspace context', async () => {
    const kept = { ...artifact, retention: { mode: 'keep', trashAt: null } };
    const stdout = capture();
    const fetch = vi.fn(async () => Response.json(kept));
    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'artifacts',
        'retention',
        'set',
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
        '--artifact',
        artifact.artifactId,
        '--mode',
        'keep',
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout: stdout.write,
        stderr() {},
        fetch,
      },
    );
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.value())).toEqual(kept);
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/workspaces/workspace-main/artifacts/${artifact.artifactId}/retention`,
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: 'PATCH',
      body: JSON.stringify({ mode: 'keep' }),
    });
  });

  it('lists Trash and resolves a Protected link without sending its fragment', async () => {
    const trash = {
      apiVersion: 'v1',
      items: [
        {
          apiVersion: 'v1',
          artifact,
          deletedAt: '2026-08-18T12:00:00.000Z',
          purgeAt: '2026-09-17T12:00:00.000Z',
          reason: 'retention',
        },
      ],
      nextCursor: null,
    };
    const stdout = capture();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(trash))
      .mockResolvedValueOnce(Response.json(shareSummary));
    const runtime = {
      env: { SHELF_TOKEN: 'secret-token' },
      stdout: stdout.write,
      stderr() {},
      fetch,
    };
    expect(
      await runCli(
        [
          'node',
          'shelf',
          'trash',
          'list',
          '--url',
          'https://shelf.example',
          '--workspace',
          'workspace-main',
          '--search',
          artifact.artifactId,
        ],
        runtime,
      ),
    ).toBe(0);
    expect(JSON.parse(stdout.value())).toEqual(trash);
    const resolved = capture();
    const protectedUrl = `https://elsewhere.example${recoveryResult.recoveryShare.url}`;
    expect(
      await runCli(
        [
          'node',
          'shelf',
          'artifacts',
          'resolve',
          '--url',
          'https://shelf.example',
          '--workspace',
          'workspace-main',
          '--from',
          protectedUrl,
        ],
        { ...runtime, stdout: resolved.write },
      ),
    ).toBe(0);
    expect(JSON.parse(resolved.value())).toMatchObject({
      url: `https://shelf.example${recoveryResult.recoveryShare.url}`,
    });
    expect(fetch.mock.calls[1]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/workspaces/workspace-main/shares/resolve?shareId=${recoveryResult.recoveryShare.shareId}`,
    );
    expect(fetch.mock.calls[1]?.[0].toString()).not.toContain('#');
  });

  it('downloads exact immutable revision bytes to an explicit new path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shelf-revision-download-'));
    roots.push(root);
    const output = join(root, 'CHANGELOG.md');
    const bytes = '# Exact revision\n';
    const stdout = capture();
    const fetch = vi.fn(
      async () =>
        new Response(bytes, {
          status: 200,
          headers: {
            'content-length': String(Buffer.byteLength(bytes)),
            'content-type': 'text/markdown',
            etag: `"sha256:${'b'.repeat(64)}"`,
          },
        }),
    );

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'revisions',
        'download',
        '--url',
        'https://shelf.example',
        '--revision',
        revision.revisionId,
        '--output',
        output,
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout: stdout.write,
        stderr() {},
        fetch,
      },
    );

    expect(exitCode).toBe(0);
    expect(await readFile(output, 'utf8')).toBe(bytes);
    expect(JSON.parse(stdout.value())).toEqual({
      apiVersion: 'v1',
      operation: 'revision.download',
      revisionId: revision.revisionId,
      output,
      byteCount: Buffer.byteLength(bytes),
      mediaType: 'text/markdown',
      entityTag: `"sha256:${'b'.repeat(64)}"`,
    });
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/revisions/${revision.revisionId}/content`,
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: 'GET',
      headers: expect.objectContaining({ authorization: 'Bearer secret-token' }),
    });
  });

  it('refuses overwrite by default and replaces atomically only with --overwrite', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shelf-revision-overwrite-'));
    roots.push(root);
    const output = join(root, 'artifact.bin');
    await writeFile(output, 'old bytes');
    const stderr = capture();
    const fetch = vi.fn(
      async () =>
        new Response('new bytes', {
          headers: { 'content-length': '9', 'content-type': 'application/octet-stream' },
        }),
    );
    const args = [
      'node',
      'shelf',
      'revisions',
      'download',
      '--url',
      'https://shelf.example',
      '--revision',
      revision.revisionId,
      '--output',
      output,
    ];

    expect(
      await runCli(args, {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout() {},
        stderr: stderr.write,
        fetch,
      }),
    ).toBe(2);
    expect(await readFile(output, 'utf8')).toBe('old bytes');
    expect(fetch).not.toHaveBeenCalled();

    expect(
      await runCli([...args, '--overwrite'], {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout() {},
        stderr() {},
        fetch,
      }),
    ).toBe(0);
    expect(await readFile(output, 'utf8')).toBe('new bytes');
  });

  it('leaves no output file when streamed bytes do not match the declared length', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shelf-revision-truncated-'));
    roots.push(root);
    const output = join(root, 'artifact.bin');
    const stderr = capture();
    const fetch = vi.fn(
      async () =>
        new Response('short', {
          headers: { 'content-length': '9', 'content-type': 'application/octet-stream' },
        }),
    );

    expect(
      await runCli(
        [
          'node',
          'shelf',
          'revisions',
          'download',
          '--url',
          'https://shelf.example',
          '--revision',
          revision.revisionId,
          '--output',
          output,
        ],
        {
          env: { SHELF_TOKEN: 'secret-token' },
          stdout() {},
          stderr: stderr.write,
          fetch,
        },
      ),
    ).toBe(1);
    expect(JSON.parse(stderr.value())).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
    await expect(readFile(output)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('documents revision download safety and required output path', async () => {
    const stdout = capture();
    expect(
      await runCli(['node', 'shelf', 'revisions', 'download', '--help'], {
        env: {},
        stdout: stdout.write,
        stderr() {},
      }),
    ).toBe(0);
    expect(stdout.value()).toContain('--output <path>');
    expect(stdout.value()).toContain('--overwrite');
    expect(stdout.value()).toContain('refuses to replace');
    expect(stdout.value()).toContain('SHELF_TOKEN');
  });

  it('shows one artifact through the shelf command', async () => {
    const stdout = capture();
    const fetch = vi.fn(async () => Response.json(artifact));

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'artifacts',
        'show',
        '--url',
        'https://shelf.example',
        '--artifact',
        artifact.artifactId,
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout: stdout.write,
        stderr() {},
        fetch,
      },
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.value())).toEqual(artifact);
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/artifacts/${artifact.artifactId}`,
    );
  });

  it('pages one artifact history through the shelf command', async () => {
    const page = {
      apiVersion: 'v1',
      artifactId: artifact.artifactId,
      workspaceId: artifact.workspaceId,
      items: [revision],
      liveGroups: [],
      nextCursor: null,
    };
    const stdout = capture();
    const fetch = vi.fn(async () => Response.json(page));

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'artifacts',
        'history',
        '--url',
        'https://shelf.example',
        '--artifact',
        artifact.artifactId,
        '--limit',
        '5',
        '--order',
        'oldest',
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout: stdout.write,
        stderr() {},
        fetch,
      },
    );

    expect(exitCode).toBe(0);
    const { liveGroups: _, ...fileHistory } = page;
    expect(JSON.parse(stdout.value())).toEqual(fileHistory);
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/artifacts/${artifact.artifactId}/revisions?limit=5&order=oldest&includeLiveGroups=true`,
    );
  });

  it('renames artifact presentation through the shelf command', async () => {
    const renamed = { ...artifact, name: 'Project notes' };
    const stdout = capture();
    const fetch = vi.fn(async () => Response.json(renamed));

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'artifacts',
        'rename',
        '--url',
        'https://shelf.example',
        '--artifact',
        artifact.artifactId,
        '--name',
        'Project notes',
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout: stdout.write,
        stderr() {},
        fetch,
      },
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.value())).toEqual(renamed);
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/artifacts/${artifact.artifactId}`,
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'PATCH' });
  });

  it('accepts a 255-character Unicode artifact name', async () => {
    const name = '📚'.repeat(255);
    const renamed = { ...artifact, name };
    const stdout = capture();
    const fetch = vi.fn(async () => Response.json(renamed));

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'artifacts',
        'rename',
        '--url',
        'https://shelf.example',
        '--artifact',
        artifact.artifactId,
        '--name',
        name,
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout: stdout.write,
        stderr() {},
        fetch,
      },
    );

    expect(exitCode).toBe(0);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ body: JSON.stringify({ name }) });
  });

  it('restores an immutable revision through the shelf command', async () => {
    const sourceRevisionId = 'rev_AAAAAAAAAAAAAAAAAAAAAA';
    const result = {
      apiVersion: 'v1',
      kind: 'file',
      workspaceId: artifact.workspaceId,
      artifactId: artifact.artifactId,
      revisionId: 'rev_CCCCCCCCCCCCCCCCCCCCCC',
      revisionNumber: 4,
      sourceRevisionId,
      contentHash: `sha256:${'a'.repeat(64)}`,
      byteCount: 18,
      fileCount: 1,
      provenance: {
        classification: 'restore',
        observed: { actorId: 'actor-restorer', operation: 'revision.restore' },
        source: { revisionId: sourceRevisionId },
      },
      requestId: 'request-restore',
      paths: {
        artifact: `/api/v1/artifacts/${artifact.artifactId}`,
        revision: '/api/v1/revisions/rev_CCCCCCCCCCCCCCCCCCCCCC',
        content: '/api/v1/revisions/rev_CCCCCCCCCCCCCCCCCCCCCC/content',
      },
      replayed: false,
    };
    const stdout = capture();
    const fetch = vi.fn(async () => Response.json(result, { status: 201 }));

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'artifacts',
        'restore',
        '--url',
        'https://shelf.example',
        '--workspace',
        artifact.workspaceId,
        '--artifact',
        artifact.artifactId,
        '--revision',
        sourceRevisionId,
        '--idempotency-key',
        'restore-version-one',
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout: stdout.write,
        stderr() {},
        fetch,
      },
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.value())).toEqual(result);
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/workspaces/${artifact.workspaceId}/artifacts/${artifact.artifactId}/restores`,
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({ 'idempotency-key': 'restore-version-one' }),
      body: JSON.stringify({ sourceRevisionId }),
    });
  });

  it('soft-deletes an artifact through the shelf command', async () => {
    const result = {
      apiVersion: 'v1',
      workspaceId: artifact.workspaceId,
      artifactId: artifact.artifactId,
      deletedAt: '2026-08-18T12:00:00.000Z',
      recoverableUntil: '2026-09-17T12:00:00.000Z',
      reason: 'manual',
      revokedShareCount: 2,
    };
    const stdout = capture();
    const fetch = vi.fn(async () => Response.json(result));

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'artifacts',
        'delete',
        '--url',
        'https://shelf.example',
        '--artifact',
        artifact.artifactId,
        '--confirm',
        artifact.artifactId,
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout: stdout.write,
        stderr() {},
        fetch,
      },
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.value())).toEqual(result);
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/artifacts/${artifact.artifactId}`,
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'DELETE' });
  });

  it('refuses artifact deletion when confirmation does not exactly match without fetching', async () => {
    const stderr = capture();
    const fetch = vi.fn();

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'artifacts',
        'delete',
        '--url',
        'https://shelf.example',
        '--artifact',
        artifact.artifactId,
        '--confirm',
        'art_BBBBBBBBBBBBBBBBBBBBBB',
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout() {},
        stderr: stderr.write,
        fetch,
      },
    );

    expect(exitCode).toBe(2);
    expect(JSON.parse(stderr.value())).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('permanently deletes one Trash artifact and empties a workspace Trash', async () => {
    const permanentResult = {
      apiVersion: 'v1',
      workspaceId: artifact.workspaceId,
      artifactId: artifact.artifactId,
      status: 'purged',
    };
    const emptyResult = {
      apiVersion: 'v1',
      workspaceId: artifact.workspaceId,
      purgedArtifactCount: 3,
    };
    const stdout = capture();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(permanentResult))
      .mockResolvedValueOnce(Response.json(emptyResult));
    const runtime = {
      env: { SHELF_TOKEN: 'secret-token' },
      stdout: stdout.write,
      stderr() {},
      fetch,
    };

    expect(
      await runCli(
        [
          'node',
          'shelf',
          'trash',
          'delete',
          '--url',
          'https://shelf.example',
          '--artifact',
          artifact.artifactId,
          '--confirm',
          artifact.artifactId,
        ],
        runtime,
      ),
    ).toBe(0);
    expect(JSON.parse(stdout.value())).toEqual(permanentResult);
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/trash/${artifact.artifactId}`,
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: 'DELETE',
      body: JSON.stringify({ confirmArtifactId: artifact.artifactId }),
    });

    const emptyStdout = capture();
    expect(
      await runCli(
        [
          'node',
          'shelf',
          'trash',
          'empty',
          '--url',
          'https://shelf.example',
          '--workspace',
          artifact.workspaceId,
          '--confirm',
          artifact.workspaceId,
        ],
        { ...runtime, stdout: emptyStdout.write },
      ),
    ).toBe(0);
    expect(JSON.parse(emptyStdout.value())).toEqual(emptyResult);
    expect(fetch.mock.calls[1]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/workspaces/${artifact.workspaceId}/trash`,
    );
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({
      method: 'DELETE',
      body: JSON.stringify({ confirmWorkspaceId: artifact.workspaceId }),
    });
  });

  it('refuses Empty Trash when confirmation does not match without fetching', async () => {
    const stderr = capture();
    const fetch = vi.fn();
    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'trash',
        'empty',
        '--url',
        'https://shelf.example',
        '--workspace',
        artifact.workspaceId,
        '--confirm',
        'workspace-other',
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout() {},
        stderr: stderr.write,
        fetch,
      },
    );
    expect(exitCode).toBe(2);
    expect(JSON.parse(stderr.value())).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('recovers an artifact through the shelf command', async () => {
    const stdout = capture();
    const fetch = vi.fn(async () => Response.json(recoveryResult));

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'artifacts',
        'recover',
        '--url',
        'https://shelf.example',
        '--artifact',
        artifact.artifactId,
        '--idempotency-key',
        'recover-readme',
      ],
      {
        env: { SHELF_TOKEN: 'secret-token' },
        stdout: stdout.write,
        stderr() {},
        fetch,
      },
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.value())).toEqual({
      ...recoveryResult,
      recoveryShare: {
        ...recoveryResult.recoveryShare,
        url: `https://shelf.example${recoveryResult.recoveryShare.url}`,
      },
    });
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/artifacts/${artifact.artifactId}/recovery`,
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({ 'idempotency-key': 'recover-readme' }),
    });
  });

  it('reuses the generated recovery key after a lost reply, with a new key after success', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'shelf-recover-'));
    roots.push(dataDirectory);
    const keys: (string | null)[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, request) => {
      keys.push(new Headers(request?.headers).get('idempotency-key'));
      if (keys.length === 1) throw new Error('reply lost');
      return Response.json(recoveryResult);
    });
    const recover = (group: string) =>
      runCli(
        ['node', 'shelf', group, 'recover', '--url', 'https://shelf.example'].concat(
          '--artifact',
          artifact.artifactId,
        ),
        {
          env: { SHELF_TOKEN: 'secret-token', SHELF_DATA_DIR: dataDirectory },
          stdout() {},
          stderr() {},
          fetch,
        },
      );

    expect(await recover('artifacts')).toBe(6);
    expect(await recover('trash')).toBe(0);
    expect(await recover('artifacts')).toBe(0);
    expect(keys[0]).toMatch(/^artifact-recover-[0-9a-f-]{36}$/u);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});
