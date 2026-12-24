import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runCli } from '../src/index.js';

const ids = {
  artifact: 'art_AAAAAAAAAAAAAAAAAAAAAA',
  second: 'art_DDDDDDDDDDDDDDDDDDDDDD',
  revision: 'rev_BBBBBBBBBBBBBBBBBBBBBB',
  share: 'shr_CCCCCCCCCCCCCCCCCCCCCC',
  thread: 'thread_01',
  post: 'post_01',
};

const thread = {
  threadId: ids.thread,
  workspaceId: 'workspace-main',
  artifactId: ids.artifact,
  shareId: 'shr_CCCCCCCCCCCCCCCCCCCCCC',
  revisionId: ids.revision,
  visibility: 'private',
  anchor: { revisionId: ids.revision, kind: 'file' },
  anchorStatus: 'exact',
  resolvedAt: null,
  createdAt: '2026-08-18T12:00:00.000Z',
  updatedAt: '2026-08-18T12:00:00.000Z',
  permissions: { canReply: true, canResolve: true, canReopen: false },
  posts: [
    {
      postId: ids.post,
      threadId: ids.thread,
      body: 'Please review this.',
      author: { kind: 'visitor', participantId: 'visitor_opaque', displayName: 'Reviewer' },
      permissions: { canEdit: false, canDelete: false, canModerate: true },
      createdAt: '2026-08-18T12:00:00.000Z',
      editedAt: null,
      deletedAt: null,
      hiddenAt: null,
    },
  ],
};

const directories: string[] = [];

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'shelf-comments-cli-'));
  directories.push(directory);
  return directory;
}

function capture() {
  let value = '';
  return { write: (chunk: string) => (value += chunk), value: () => value };
}

function runtime(fetch: typeof globalThis.fetch, dataDirectory = temporaryDirectory()) {
  const stdout = capture();
  const stderr = capture();
  return {
    stdout,
    stderr,
    value: {
      env: { SHELF_TOKEN: 'secret-token', SHELF_DATA_DIR: dataDirectory },
      stdout: stdout.write,
      stderr: stderr.write,
      fetch,
    },
  };
}

describe('shelf comments', () => {
  it('documents authenticated review commands and pagination status', async () => {
    const output = runtime(vi.fn() as typeof globalThis.fetch);
    const exitCode = await runCli(['node', 'shelf', 'comments', '--help'], output.value);
    expect(exitCode).toBe(0);
    expect(output.stdout.value()).toContain('list');
    expect(output.stdout.value()).toContain('create');
    expect(output.stdout.value()).toContain('reply');
    expect(output.stdout.value()).toContain('edit');
    expect(output.stdout.value()).toContain('delete');
    expect(output.stdout.value()).toContain('summaries');
    expect(output.stdout.value()).toContain('hide');
  });

  it('lists threads for the latest revision by default and supports an explicit revision', async () => {
    const page = { items: [thread], nextCursor: null };
    const fetch = vi.fn(async () => Response.json(page));
    const output = runtime(fetch);
    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'comments',
        'list',
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
        '--artifact',
        ids.artifact,
        '--revision',
        ids.revision,
      ],
      output.value,
    );
    expect(exitCode).toBe(0);
    expect(JSON.parse(output.stdout.value())).toEqual(page);
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/workspaces/workspace-main/artifacts/${ids.artifact}/comments?currentRevisionId=${ids.revision}`,
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      headers: expect.objectContaining({ authorization: 'Bearer secret-token' }),
    });
  });

  it('passes comment pagination options through to the API', async () => {
    const fetch = vi.fn(async () => Response.json({ items: [thread], nextCursor: 'older' }));
    const output = runtime(fetch);
    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'comments',
        'list',
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
        '--artifact',
        ids.artifact,
        '--cursor',
        'cursor-token',
        '--limit',
        '10',
      ],
      output.value,
    );
    expect(exitCode).toBe(0);
    expect(fetch.mock.calls[0]?.[0].toString()).toContain('cursor=cursor-token');
    expect(fetch.mock.calls[0]?.[0].toString()).toContain('limit=10');
    expect(JSON.parse(output.stdout.value()).nextCursor).toBe('older');
  });

  it('creates a share-scoped review thread with a line anchor', async () => {
    const fetch = vi.fn(async () => Response.json(thread, { status: 201 }));
    const output = runtime(fetch);
    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'comments',
        'create',
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
        '--artifact',
        ids.artifact,
        '--share',
        ids.share,
        '--revision',
        ids.revision,
        '--path',
        'src/main.ts',
        '--start-line',
        '12',
        '--end-line',
        '14',
        '--body',
        'Please revisit this.',
        '--display-name',
        'Release bot',
      ],
      output.value,
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(output.stdout.value())).toEqual(thread);
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/workspaces/workspace-main/artifacts/${ids.artifact}/comments/threads`,
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({
        shareId: ids.share,
        anchor: {
          revisionId: ids.revision,
          kind: 'range',
          path: 'src/main.ts',
          startLine: 12,
          endLine: 14,
        },
        body: 'Please revisit this.',
        displayName: 'Release bot',
      }),
    });
  });

  it.each([
    ['edit', { action: 'edit', body: 'Updated reply.' }],
    ['delete', { action: 'delete' }],
  ] as const)('mutates an authenticated actor own post with comments %s', async (command, body) => {
    const fetch = vi.fn(async () => Response.json(thread.posts[0]));
    const output = runtime(fetch);
    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'comments',
        command,
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
        '--artifact',
        ids.artifact,
        '--post',
        ids.post,
        ...(command === 'edit' ? ['--body', 'Updated reply.'] : []),
      ],
      output.value,
    );

    expect(exitCode).toBe(0);
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      `https://shelf.example/api/v1/workspaces/workspace-main/artifacts/${ids.artifact}/comments/posts/${ids.post}`,
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'PATCH', body: JSON.stringify(body) });
  });

  it.each([
    ['reply', 'POST', `/comments/threads/${ids.thread}/replies`, { body: 'Done.' }],
    ['resolve', 'PATCH', `/comments/threads/${ids.thread}`, { status: 'resolve' }],
    ['reopen', 'PATCH', `/comments/threads/${ids.thread}`, { status: 'reopen' }],
    ['hide', 'PATCH', `/comments/posts/${ids.post}`, { moderation: 'hide' }],
    ['unhide', 'PATCH', `/comments/posts/${ids.post}`, { moderation: 'unhide' }],
  ] as const)(
    'runs %s through the authenticated moderator route',
    async (command, method, suffix, body) => {
      const fetch = vi.fn(async () =>
        Response.json(
          command === 'reply' || command === 'hide' || command === 'unhide'
            ? thread.posts[0]
            : thread,
          {
            status: command === 'reply' ? 201 : 200,
          },
        ),
      );
      const output = runtime(fetch);
      const args = [
        'node',
        'shelf',
        'comments',
        command,
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
        '--artifact',
        ids.artifact,
        ...(command === 'hide' || command === 'unhide'
          ? ['--post', ids.post]
          : ['--thread', ids.thread]),
        ...(command === 'reply' ? ['--body', 'Done.'] : []),
      ];
      const exitCode = await runCli(args, output.value);
      expect(exitCode).toBe(0);
      expect(JSON.parse(output.stdout.value())).toEqual(
        command === 'reply' || command === 'hide' || command === 'unhide'
          ? thread.posts[0]
          : thread,
      );
      expect(fetch.mock.calls[0]?.[0].toString()).toBe(
        `https://shelf.example/api/v1/workspaces/workspace-main/artifacts/${ids.artifact}${suffix}`,
      );
      expect(fetch.mock.calls[0]?.[1]).toMatchObject({
        method,
        body: JSON.stringify(body),
        headers: expect.objectContaining({ authorization: 'Bearer secret-token' }),
      });
    },
  );

  it('sends an optional trimmed display name with a moderator reply', async () => {
    const fetch = vi.fn(async () => Response.json(thread.posts[0], { status: 201 }));
    const output = runtime(fetch);
    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'comments',
        'reply',
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
        '--artifact',
        ids.artifact,
        '--thread',
        ids.thread,
        '--body',
        'Done.',
        '--display-name',
        '  Release bot  ',
      ],
      output.value,
    );

    expect(exitCode).toBe(0);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ body: 'Done.', displayName: 'Release bot' }),
    });
  });

  it.each([
    ['an empty display name', 'Done.', ['--display-name', '   ']],
    ['an oversized display name', 'Done.', ['--display-name', 'n'.repeat(129)]],
    ['a blank body', '   ', []],
    ['an oversized body', 'b'.repeat(20_001), []],
  ] as const)('rejects a reply with %s before contacting the API', async (_name, body, extra) => {
    const fetch = vi.fn();
    const output = runtime(fetch);

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'comments',
        'reply',
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
        '--artifact',
        ids.artifact,
        '--thread',
        ids.thread,
        '--body',
        body,
        ...extra,
      ],
      output.value,
    );

    expect(exitCode).toBe(2);
    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.parse(output.stderr.value())).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
  });

  it.each([
    ['reply', ['--thread', ids.thread], thread.posts[0]],
    ['create', ['--share', ids.share, '--revision', ids.revision], thread],
  ] as const)(
    'reuses the generated %s key after a lost reply, with a new key after success',
    async (command, target, result) => {
      const directory = temporaryDirectory();
      const keys: (string | null)[] = [];
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, request) => {
        keys.push(new Headers(request?.headers).get('idempotency-key'));
        if (keys.length === 1) throw new Error('reply lost');
        return Response.json(result, { status: 201 });
      });
      const context = ['--url', 'https://shelf.example', '--workspace', 'workspace-main'];
      const comment = ['--artifact', ids.artifact, ...target, '--body', 'Done.'];
      const args = ['node', 'shelf', 'comments', command, ...context, ...comment];
      expect(await runCli(args, runtime(fetch, directory).value)).toBe(6);
      expect(await runCli(args, runtime(fetch, directory).value)).toBe(0);
      expect(await runCli(args, runtime(fetch, directory).value)).toBe(0);
      expect(
        await runCli([...args, '--idempotency-key', 'mine'], runtime(fetch, directory).value),
      ).toBe(0);
      expect(keys[0]).toMatch(new RegExp(`^comment-${command}-[0-9a-f-]{36}$`, 'u'));
      expect(keys[1]).toBe(keys[0]);
      expect(keys[2]).not.toBe(keys[0]);
      expect(keys[3]).toBe('mine');
    },
  );

  it('reads and resolves a full thread of maximum-length posts', async () => {
    const post = { ...thread.posts[0], body: 'é'.repeat(20_000) };
    const full = { ...thread, posts: Array.from({ length: 100 }, () => post) };
    const context = ['--url', 'https://shelf.example', '--workspace', 'workspace-main'];
    const target = [...context, '--artifact', ids.artifact];
    const list = runtime(vi.fn(async () => Response.json({ items: [full], nextCursor: null })));
    expect(await runCli(['node', 'shelf', 'comments', 'list', ...target], list.value)).toBe(0);
    const resolve = runtime(vi.fn(async () => Response.json(full)));
    expect(
      await runCli(
        ['node', 'shelf', 'comments', 'resolve', ...target, '--thread', ids.thread],
        resolve.value,
      ),
    ).toBe(0);
    expect(JSON.parse(resolve.stdout.value()).posts).toHaveLength(100);
  });

  it('asks for a lower limit when a comment page is too large', async () => {
    const size = String(32 * 1024 * 1024 + 1);
    const fetch = vi.fn(async () => new Response('{}', { headers: { 'content-length': size } }));
    const output = runtime(fetch);
    const context = ['--url', 'https://shelf.example', '--workspace', 'workspace-main'];
    expect(
      await runCli(
        ['node', 'shelf', 'comments', 'list', ...context, '--artifact', ids.artifact],
        output.value,
      ),
    ).toBe(1);
    expect(JSON.parse(output.stderr.value()).error.message).toBe(
      'The Shelf response exceeds 32 MiB. Use a lower --limit.',
    );
  });

  it('summarizes comment activity for a batch of artifacts', async () => {
    const summaries = {
      items: [
        {
          artifactId: ids.artifact,
          participantCount: 1,
          participants: [
            {
              participantId: 'visitor_opaque',
              displayName: 'Reviewer',
              threadCount: 1,
              replyCount: 0,
              latestThreadId: ids.thread,
              latestActivityAt: '2026-08-18T12:00:00.000Z',
              recentThreads: [
                { threadId: ids.thread, latestActivityAt: '2026-08-18T12:00:00.000Z' },
              ],
            },
          ],
          openThreadCount: 1,
          openReplyCount: 0,
          latestActivityAt: '2026-08-18T12:00:00.000Z',
          latestThreadId: ids.thread,
        },
      ],
    };
    const fetch = vi.fn(async () => Response.json(summaries));
    const output = runtime(fetch);

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'comments',
        'summaries',
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
        '--artifact',
        ids.artifact,
        '--artifact',
        ids.second,
      ],
      output.value,
    );

    expect(exitCode).toBe(0);
    expect(JSON.parse(output.stdout.value())).toEqual(summaries);
    expect(fetch.mock.calls[0]?.[0].toString()).toBe(
      'https://shelf.example/api/v1/workspaces/workspace-main/comments/summaries',
    );
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ artifactIds: [ids.artifact, ids.second] }),
      headers: expect.objectContaining({ authorization: 'Bearer secret-token' }),
    });
  });

  it.each([
    ['a malformed artifact', [ids.artifact, 'not-an-artifact']],
    ['a repeated artifact', [ids.artifact, ids.artifact]],
    ['an oversized batch', Array.from({ length: 101 }, () => ids.artifact)],
  ] as const)(
    'rejects %s in a summaries batch before contacting the API',
    async (_name, values) => {
      const fetch = vi.fn();
      const output = runtime(fetch);

      const exitCode = await runCli(
        [
          'node',
          'shelf',
          'comments',
          'summaries',
          '--url',
          'https://shelf.example',
          '--workspace',
          'workspace-main',
          ...values.flatMap((value) => ['--artifact', value]),
        ],
        output.value,
      );

      expect(exitCode).toBe(2);
      expect(fetch).not.toHaveBeenCalled();
      expect(JSON.parse(output.stderr.value())).toMatchObject({
        error: { code: 'INVALID_REQUEST' },
      });
    },
  );

  it('requires at least one artifact for a summaries batch', async () => {
    const fetch = vi.fn();
    const output = runtime(fetch);

    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'comments',
        'summaries',
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
      ],
      output.value,
    );

    expect(exitCode).toBe(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a malformed comment identifier before contacting the API', async () => {
    const fetch = vi.fn();
    const output = runtime(fetch);
    const exitCode = await runCli(
      [
        'node',
        'shelf',
        'comments',
        'resolve',
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-main',
        '--artifact',
        ids.artifact,
        '--thread',
        'bad\nthread',
      ],
      output.value,
    );
    expect(exitCode).toBe(2);
    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.parse(output.stderr.value())).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
  });
});
