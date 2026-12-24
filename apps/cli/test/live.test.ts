import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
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

async function run(
  fetch: typeof globalThis.fetch,
  args: string[],
  dataDirectory?: string,
  input?: string,
) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(['node', 'shelf', 'live', ...args, '--url', origin], {
    env: { SHELF_TOKEN: 'token-secret', SHELF_DATA_DIR: dataDirectory ?? (await temporaryDir()) },
    ...(input === undefined ? {} : { stdin: Readable.from([Buffer.from(input)]) }),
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
        body: expect.any(String),
      }),
    );
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      ...payload,
      idempotencyKey: expect.any(String),
    });
  });

  it('reuses the generated create key after a lost reply, with a new key after success', async () => {
    const directory = await temporaryDir();
    const bodies: { idempotencyKey: string }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, request) => {
      bodies.push(JSON.parse(String(request?.body)));
      if (bodies.length === 1) throw new Error('reply lost');
      return Response.json(
        { ...common, workspaceId, kind: 'live', liveType: 'doc', editMode: 'open', epoch: 1 },
        { status: 201 },
      );
    });
    const text = ['--title', 'Report', '--description', 'Revenue'];
    const args = ['create', '--workspace', workspaceId, '--type', 'doc', ...text];
    expect((await run(fetch, args, directory)).code).toBe(6);
    expect((await run(fetch, args, directory)).code).toBe(0);
    expect((await run(fetch, args, directory)).code).toBe(0);
    expect((await run(fetch, [...args, '--idempotency-key', 'mine'], directory)).code).toBe(0);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]?.idempotencyKey).not.toBe(bodies[0]?.idempotencyKey);
    expect(bodies[3]?.idempotencyKey).toBe('mine');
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

  it.each([
    [true, 6],
    [false, 5],
  ] as const)(
    'maps a live restore conflict with retryable=%s to exit %s',
    async (retryable, code) => {
      const result = {
        error: {
          code: 'LIVE_EDIT_CONFLICT',
          message: 'Restore conflicted with another edit.',
          retryable,
          requestId: 'test',
        },
      };
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(Response.json(result, { status: 409 }));
      expect(
        await run(fetch, [
          'restore',
          '--artifact',
          artifactId,
          '--revision',
          'rev_0123456789abcdefghijkl',
          '--idempotency-key',
          'retry-restore',
        ]),
      ).toEqual({ code, stdout: '', stderr: `${JSON.stringify(result)}\n` });
    },
  );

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

  it.each([
    ['1m', 60],
    ['60', 60],
    ['2hr', 7200],
    ['90d', 7_776_000],
    ['never', null],
  ])('sets --stale-after %s in seconds', async (duration, staleAfter) => {
    const schema = { type: 'object' };
    const path = join(await temporaryDir(), 'schema.json');
    await writeFile(path, JSON.stringify(schema));
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, request) => {
      const settings = JSON.parse(String(request?.body));
      expect(settings).toMatchObject({ staleAfter });
      return Response.json({
        ...common,
        slot: { ...settings, slotName: 'revenue', updatedAt: null, stale: false },
      });
    });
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
      '--stale-after',
      duration,
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ slot: { staleAfter, stale: false } });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(['59', '91d', '1.5m', 'NaN'])(
    'rejects --stale-after %s before making a request',
    async (duration) => {
      const path = join(await temporaryDir(), 'schema.json');
      await writeFile(path, '{}');
      const fetch = vi.fn<typeof globalThis.fetch>();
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
        '--stale-after',
        duration,
      ]);
      expect(result.code).toBe(2);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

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

  it.each([
    ['push', 'proxy error page', 6],
    ['push', 'reply cut off mid-read', 6],
    ['push', 'malformed success', 1],
    ['edit', 'proxy error page', 6],
    ['edit', 'reply cut off mid-read', 6],
    ['edit', 'malformed success', 1],
  ] as const)('keeps the %s key after a %s', async (command, reply, exitCode) => {
    const directory = await temporaryDir();
    const path = join(directory, 'input.json');
    await writeFile(
      path,
      JSON.stringify(
        command === 'push' ? [{ count: 3 }] : [{ op: 'deleteBlock', blockId: 'intro' }],
      ),
    );
    const replies = {
      'proxy error page': () => new Response('<h1>Bad Gateway</h1>', { status: 502 }),
      'reply cut off mid-read': () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error('socket closed'));
            },
          }),
        ),
      'malformed success': () => new Response('{"apiVersion":'),
    };
    const rejection = {
      error: {
        code: 'INVALID_REQUEST',
        message: 'Rejected.',
        retryable: false,
        requestId: 'request-1',
      },
    };
    const keys: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, request) => {
      keys.push(JSON.parse(String(request?.body)).idempotencyKey);
      return keys.length === 1 ? replies[reply]() : Response.json(rejection, { status: 400 });
    });
    const args =
      command === 'push'
        ? ['push', '--artifact', artifactId, '--slot', 'revenue', '--file', path]
        : ['edit', '--artifact', artifactId, '--ops', path];

    expect(await run(fetch, args, directory)).toMatchObject({ code: exitCode, stdout: '' });
    expect((await run(fetch, args, directory)).code).toBe(5);
    expect((await run(fetch, args, directory)).code).toBe(5);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});

describe('live imports and exports', () => {
  it.each(['doc', 'slides'])('imports Markdown into %s at create time', async (liveType) => {
    const source = join(await temporaryDir(), 'opening.md');
    const content = '# Opening\n\nA new draft.\n';
    await writeFile(source, content);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        Response.json(
          { ...common, workspaceId, kind: 'live', liveType, editMode: 'open', epoch: 1 },
          { status: 201 },
        ),
      );
    const result = await run(fetch, [
      'create',
      '--type',
      liveType,
      '--from',
      source,
      '--workspace',
      workspaceId,
      '--title',
      'Draft',
      '--description',
      'Agenda',
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      workspaceId,
      liveType,
      title: 'Draft',
      description: 'Agenda',
      importContent: { format: 'markdown', content },
      idempotencyKey: expect.any(String),
    });
  });

  it.each([
    ['create', '--title', 'Draft', '--description', 'Agenda'],
    ['edit', '--artifact', artifactId, '--ops', 'unused.json'],
  ])('reports the accepted live types for %s', async (...args) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const result = await run(fetch, [...args, '--type', 'table']);
    expect(result.code).toBe(2);
    for (const type of ['doc', 'slides', 'data', 'board', 'sheet'])
      expect(result.stderr).toContain(type);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads and writes board TLDraw content as JSON', async () => {
    const output = join(await temporaryDir(), 'board.tldr');
    const content = { tldrawFileFormatVersion: 1, records: [], schema: { schemaVersion: 2 } };
    const response = { ...common, format: 'tldr', content };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => Response.json(response));
    const args = ['--artifact', artifactId, '--format', 'tldr'];
    const read = await run(fetch, ['read', ...args]);
    expect(read.code).toBe(0);
    expect(JSON.parse(read.stdout)).toEqual(response);
    const exported = await run(fetch, ['export', ...args, '--output', output]);
    expect(exported.code).toBe(0);
    expect(JSON.parse(await readFile(output, 'utf8'))).toEqual(content);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url] of fetch.mock.calls)
      expect(String(url)).toBe(`${base}/${artifactId}/content?format=tldr`);
  });

  it('returns exit 6 and leaves no file when a board image is unavailable', async () => {
    const directory = await temporaryDir();
    const error = {
      code: 'CONTENT_UNAVAILABLE',
      message: 'A board image is unavailable. Retry the export.',
      retryable: true,
      requestId: 'board-export',
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ error }, { status: 503 }));
    const result = await run(fetch, [
      'export',
      '--artifact',
      artifactId,
      '--format',
      'tldr',
      '--output',
      join(directory, 'board.tldr'),
    ]);
    expect(result.code).toBe(6);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toEqual({ error });
    expect(await readdir(directory)).toEqual([]);
  });

  it('reads a Markdown response above one MiB', async () => {
    const response = { ...common, format: 'markdown', content: 'line\n'.repeat(225_000) };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(response));
    const read = await run(fetch, ['read', '--artifact', artifactId, '--format', 'markdown']);
    expect(read.code).toBe(0);
    expect(JSON.parse(read.stdout)).toEqual(response);
  });

  it('sends an XLSX import at 10 MiB and rejects an extra byte before upload', async () => {
    const path = join(await temporaryDir(), 'sheet.xlsx');
    const size = 10 * 1024 * 1024;
    await writeFile(path, '');
    await truncate(path, size);
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, request) => {
      const { importContent } = JSON.parse(String(request?.body));
      expect(importContent.format).toBe('xlsx');
      expect(Buffer.byteLength(importContent.content, 'base64')).toBe(size);
      return Response.json(
        { ...common, workspaceId, kind: 'live', liveType: 'sheet', editMode: 'open', epoch: 1 },
        { status: 201 },
      );
    });
    const args = [
      'create',
      '--type',
      'sheet',
      '--workspace',
      workspaceId,
      '--title',
      'Sheet',
      '--description',
      'Import',
      '--from',
      path,
    ];
    expect((await run(fetch, args)).code).toBe(0);
    await truncate(path, size + 1);
    expect((await run(fetch, args)).stderr).toContain('10 MiB');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('downloads DOCX from one server export request', async () => {
    const output = join(await temporaryDir(), 'doc.docx');
    const fixture = Buffer.from('PK docx fixture');
    const mediaType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(fixture, { headers: { 'content-type': mediaType } }));
    const result = await run(fetch, [
      'export',
      '--artifact',
      artifactId,
      '--format',
      'docx',
      '--output',
      output,
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      output,
      byteCount: fixture.length,
      entityTag: null,
      mediaType,
    });
    expect(await readFile(output)).toEqual(fixture);
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(fetch.mock.calls[0]?.[0])).toBe(`${base}/${artifactId}/export?format=docx`);
  });

  it('cancels oversized streaming exports and preserves an existing destination', async () => {
    const directory = await temporaryDir();
    const output = join(directory, 'slides.html');
    await writeFile(output, 'previous export');
    const cancel = vi.fn();
    const chunk = new Uint8Array(1024 * 1024);
    const body = new ReadableStream({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel,
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(body, { headers: { 'content-type': 'text/html' } }));
    const result = await run(fetch, [
      'export',
      '--artifact',
      artifactId,
      '--format',
      'html',
      '--output',
      output,
      '--overwrite',
    ]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr).error.message).toContain('download size limit');
    expect(cancel).toHaveBeenCalledOnce();
    expect(await readFile(output, 'utf8')).toBe('previous export');
    expect(await readdir(directory)).toEqual(['slides.html']);
  });
});

const examples = [
  {
    liveType: 'doc',
    operations: [{ op: 'replaceText', blockId: 'intro', search: 'old', replacement: 'new' }],
    format: 'markdown',
    content: 'line\n'.repeat(225_000),
  },
  {
    liveType: 'slides',
    operations: [
      { op: 'addSlide', slideId: 'intro', afterSlideId: null, slide: { layout: 'title' } },
    ],
    format: 'json',
    content: { type: 'doc', content: [{ type: 'slide' }] },
  },
  {
    liveType: 'data',
    operations: [{ op: 'deleteTile', tileId: 'old' }],
    format: 'json',
    content: { tiles: {}, layout: {} },
  },
  {
    liveType: 'board',
    operations: [
      {
        op: 'createShapes',
        shapes: [{ shapeId: 'box', shape: { type: 'geo', props: { text: 'Review' } } }],
      },
    ],
    format: 'tldr',
    content: { tldrawFileFormatVersion: 1, schema: { schemaVersion: 2 }, records: [] },
  },
  {
    liveType: 'sheet',
    operations: [{ op: 'setCells', cells: [{ cell: 'A1', input: 'revenue' }] }],
    format: 'csv',
    content: 'revenue\n',
  },
] as const;

const revisionId = 'rev_0123456789abcdefghijkl';
const startedAt = '2026-11-29T12:00:00.000Z';
const endedAt = '2026-11-29T12:01:00.000Z';
const history = {
  ...common,
  workspaceId,
  items: [],
  nextCursor: null,
  liveGroups: [
    {
      revisionId,
      contributors: ['agent-1'],
      steps: [{ stepId: 'step-1', actorId: 'agent-1', startedAt, endedAt }],
    },
  ],
};

it('prints live groups in CLI artifact history', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(history));
  let stdout = '';
  const code = await runCli(
    ['node', 'shelf', 'artifacts', 'history', '--artifact', artifactId, '--url', origin],
    {
      env: { SHELF_TOKEN: 'token-secret' },
      fetch,
      stdout: (line) => {
        stdout += line;
      },
      stderr: () => {},
    },
  );
  expect(code).toBe(0);
  expect(JSON.parse(stdout)).toEqual(history);
  expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get('includeLiveGroups')).toBe(
    'true',
  );
});

const freshness = { updatedAt: startedAt, staleAfter: 120, stale: true };
const slot = {
  slotName: 'revenue',
  mode: 'replace',
  rowCap: 10,
  retainVersions: 2,
  latestVersion: { version: 3, rowCount: 2 },
  ...freshness,
};
const showResult = {
  ...common,
  kind: 'live',
  liveType: 'data',
  editMode: 'locked',
  epoch: 2,
  title: 'Revenue',
  latestSealedRevisionId: revisionId,
  openGroup: null,
  slots: [slot],
};
const slotList = { ...common, items: [slot] };
const slotShow = { ...common, slot: { ...slot, schema: { type: 'object' } } };
const versionPage = {
  ...common,
  ...freshness,
  slotName: 'revenue',
  items: [{ version: 3, rowCount: 2, actorId: 'agent-1', createdAt: startedAt }],
  nextCursor: 'version_page',
};
const rowPage = {
  ...common,
  ...freshness,
  slotName: 'revenue',
  version: 3,
  createdAt: startedAt,
  rowCount: 2,
  rows: [{ cents: 123 }],
  nextCursor: 'row_page',
};

it('sets a stale threshold and reports freshness from both slot summaries', async () => {
  const schema = { type: 'object' };
  const schemaPath = join(await temporaryDir(), 'schema.json');
  await writeFile(schemaPath, JSON.stringify(schema));
  const declaration = {
    slotName: 'revenue',
    mode: 'replace',
    schema,
    rowCap: 10,
    retainVersions: 2,
    ...freshness,
  };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ ...common, slot: declaration }))
    .mockResolvedValueOnce(Response.json(slotList))
    .mockResolvedValueOnce(Response.json(showResult));
  const target = ['--artifact', artifactId];
  const set = await run(fetch, [
    'slots',
    'set',
    ...target,
    '--slot',
    'revenue',
    '--schema',
    schemaPath,
    '--mode',
    'replace',
    '--stale-after',
    '2m',
  ]);
  expect(set.code, set.stderr).toBe(0);
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    new URL(`${base}/${artifactId}/slots/revenue`),
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ schema, mode: 'replace', staleAfter: 120 }),
    }),
  );
  const list = await run(fetch, ['slots', 'list', ...target]);
  const show = await run(fetch, ['show', ...target]);
  expect(list.code, list.stderr).toBe(0);
  expect(show.code, show.stderr).toBe(0);
  expect(JSON.parse(list.stdout)).toMatchObject({ items: [freshness] });
  expect(JSON.parse(show.stdout)).toMatchObject({ slots: [freshness] });
});

it.each([
  { args: ['show'], path: '', payload: showResult },
  { args: ['slots', 'list'], path: '/slots', payload: slotList },
  {
    args: ['slots', 'show', '--slot', 'revenue'],
    path: '/slots/revenue/settings',
    payload: slotShow,
  },
  {
    args: ['slots', 'versions', '--slot', 'revenue', '--limit', '1', '--cursor', 'version_page'],
    path: '/slots/revenue/versions?limit=1&cursor=version_page',
    payload: versionPage,
  },
  {
    args: [
      'slots',
      'rows',
      '--slot',
      'revenue',
      '--cursor',
      'row_page',
      '--version',
      '3',
      '--limit',
      '2',
    ],
    path: '/slots/revenue/rows?limit=2&cursor=row_page&version=3',
    payload: rowPage,
  },
])('reads $args and keeps server fields', async ({ args, path, payload }) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(payload));
  expect(await run(fetch, [...args, '--artifact', artifactId])).toEqual({
    code: 0,
    stdout: `${JSON.stringify(payload)}\n`,
    stderr: '',
  });
  expect(fetch).toHaveBeenCalledWith(
    new URL(`${base}/${artifactId}${path}`),
    expect.objectContaining({ method: 'GET' }),
  );
});

it.each(
  [
    ['show', '--artifact', 'bad'],
    ['slots', 'show', '--artifact', artifactId, '--slot', '../revenue'],
    ['slots', 'versions', '--artifact', artifactId, '--slot', 'revenue', '--limit', '101'],
    ['slots', 'rows', '--artifact', artifactId, '--slot', 'revenue', '--version', '0'],
  ].map((args) => ({ args })),
)('rejects invalid $args before fetching', async ({ args }) => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  expect(await run(fetch, args)).toMatchObject({ code: 2, stdout: '' });
  expect(fetch).not.toHaveBeenCalled();
});

it('pipes slot declarations and schemas from stdin', async () => {
  const declaration = { slotName: 'revenue', mode: 'replace', schema: { type: 'object' } };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json(
        { ...common, workspaceId, kind: 'live', liveType: 'data', editMode: 'open', epoch: 1 },
        { status: 201 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ ...common, slot: declaration }));
  expect(
    await run(
      fetch,
      [
        'create',
        '--workspace',
        workspaceId,
        '--type',
        'data',
        '--title',
        'Revenue',
        '--description',
        'Feed',
        '--slots',
        '-',
      ],
      undefined,
      JSON.stringify([declaration]),
    ),
  ).toMatchObject({ code: 0 });
  expect(
    await run(
      fetch,
      [
        'slots',
        'set',
        '--artifact',
        artifactId,
        '--slot',
        'revenue',
        '--mode',
        'replace',
        '--schema',
        '-',
      ],
      undefined,
      JSON.stringify(declaration.schema),
    ),
  ).toMatchObject({ code: 0 });
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toHaveProperty('slots', [declaration]);
  expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({
    mode: 'replace',
    schema: declaration.schema,
  });
});

it.each([
  {
    args: ['push', '--slot', 'revenue', '--file', '-'],
    input: '[{"cents":123}]',
    payload: { ...common, slotName: 'revenue', version: 1, rowCount: 1, replayed: true },
  },
  {
    args: ['edit', '--ops', '-'],
    input: '[{"op":"setCells","cells":[{"cell":"A1","input":"123"}]}]',
    payload: { ...common, epoch: 1, committedSequence: 1, committedProgress: 1 },
  },
])('journals $args using the exact stdin bytes', async ({ args, input, payload }) => {
  const directory = await temporaryDir();
  const retry = () =>
    Response.json(
      {
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Try again',
          retryable: true,
          requestId: 'test',
        },
      },
      { status: 503 },
    );
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(retry())
    .mockResolvedValueOnce(retry())
    .mockResolvedValueOnce(Response.json(payload));
  const command = [...args, '--artifact', artifactId];
  for (const [bytes, code] of [
    [input, 6],
    [`${input}\n`, 6],
    [input, 0],
  ] as const) {
    expect(await run(fetch, command, directory, bytes)).toMatchObject({ code });
  }
  const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  const [first, different, replay] = bodies;
  expect(first.idempotencyKey).toEqual(expect.any(String));
  expect(different.idempotencyKey).not.toBe(first.idempotencyKey);
  expect(replay).toEqual(first);
  expect(first).not.toHaveProperty('liveType');
});

it('reports a server edit type mismatch with exit 5', async () => {
  const error = {
    error: {
      code: 'INVALID_REQUEST',
      message: 'The operation type does not match the artifact.',
      retryable: false,
      requestId: 'test',
    },
  };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(Response.json(error, { status: 400 }));
  const result = await run(
    fetch,
    [
      'edit',
      '--artifact',
      artifactId,
      '--type',
      'doc',
      '--ops',
      '-',
      '--idempotency-key',
      'mismatch',
    ],
    undefined,
    '[{"op":"setCells","cells":[{"cell":"A1","input":"123"}]}]',
  );
  expect(result).toEqual({ code: 5, stderr: `${JSON.stringify(error)}\n`, stdout: '' });
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toHaveProperty('liveType', 'doc');
});

async function requestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

it('serves live edits, artifact and share tools over MCP stdio', async () => {
  const directory = await temporaryDir();
  const path = '/api/v1/live/artifacts';
  const member = `${path}/${artifactId}`;
  const requests: { method: string | undefined; url: string | undefined; body: unknown }[] = [];
  const declaration = {
    slotName: 'revenue',
    schema: { type: 'object' },
    mode: 'replace',
    staleAfter: 60,
  };
  let active: (typeof examples)[number] = examples[0];
  const sharePath = `/api/v1/workspaces/${workspaceId}/shares`;
  const artifactSharePath = `/api/v1/workspaces/${workspaceId}/artifacts/${artifactId}/shares`;
  const shareId = 'shr_AAAAAAAAAAAAAAAAAAAAAA';
  const protectedShare = {
    apiVersion: 'v1',
    workspaceId,
    artifactId,
    shareId,
    visibility: 'unlisted',
    target: { mode: 'latest' },
    accessType: 'protected',
    createdAt: '2026-11-30T00:00:00.000Z',
    expiresAt: null,
    revokedAt: null,
    status: 'active',
    maxSessions: null,
    sessionsUsed: 0,
    sessionsRemaining: null,
    url: `/s/${shareId}#${'a'.repeat(43)}`,
  };
  const publicShare = {
    apiVersion: 'v1',
    workspaceId,
    artifactId,
    shareId: 'shr_BBBBBBBBBBBBBBBBBBBBBB',
    visibility: 'unlisted',
    target: { mode: 'latest' },
    accessType: 'public',
    publicCode: 'PublicCode12',
    createdAt: protectedShare.createdAt,
    expiresAt: null,
    revokedAt: null,
    status: 'active',
    url: '/s/PublicCode12',
  };
  const replies = {
    [`POST ${artifactSharePath}/defaults`]: {
      apiVersion: 'v1',
      workspaceId,
      artifactId,
      protected: protectedShare,
      public: publicShare,
    },
    [`GET ${sharePath}?limit=1&cursor=shares_page`]: {
      apiVersion: 'v1',
      workspaceId,
      items: [protectedShare],
      nextCursor: 'next',
    },
    [`GET ${member}`]: showResult,
    [`GET ${member}/slots`]: slotList,
    [`GET ${member}/slots/revenue/settings`]: slotShow,
    [`GET ${member}/slots/revenue/versions?limit=1&cursor=version_page`]: versionPage,
    [`GET ${member}/slots/revenue/rows?limit=2&cursor=row_page&version=3`]: rowPage,
    [`GET /api/v1/workspaces/${workspaceId}/artifacts?limit=20&sort=updated&order=desc&kind=live&liveType=sheet`]:
      { apiVersion: 'v1', items: [], nextCursor: null },
    [`PUT ${member}/slots/revenue`]: {
      ...common,
      slot: { ...declaration, updatedAt: '2026-11-30T00:00:00.000Z', stale: true },
    },
    [`POST ${member}/edit-mode`]: { ...common, editMode: 'open' },
    [`GET /api/v1/artifacts/${artifactId}/revisions?limit=20&order=newest&includeLiveGroups=true`]:
      history,
  };
  let exportReadable = true;
  const server = createServer(async (request, response) => {
    const body = await requestBody(request);
    const { method, url } = request;
    requests.push({ method, url, body });
    if (url === `${member}/export?format=docx` && method === 'GET') {
      response.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      response.end('PK docx fixture');
      return;
    }
    response.setHeader('Content-Type', 'application/json');
    if (url === path && method === 'POST') {
      response.writeHead(201);
      response.end(
        JSON.stringify({
          ...common,
          workspaceId,
          kind: 'live',
          liveType: body.liveType,
          editMode: 'open',
          epoch: 1,
        }),
      );
      return;
    }
    if (url === artifactSharePath && method === 'POST') {
      response.writeHead(201);
      response.end(
        JSON.stringify({ ...protectedShare, requestId: 'create-share', replayed: false }),
      );
      return;
    }
    if (url === `${member}/edits` && body.idempotencyKey === 'wrong-kind') {
      response.writeHead(400);
      response.end(
        JSON.stringify({
          error: {
            code: 'INVALID_REQUEST',
            message: 'The operation type does not match the artifact.',
            retryable: false,
            requestId: 'test',
          },
        }),
      );
      return;
    }
    const payload =
      url === `${member}/edits` && method === 'POST'
        ? { ...common, epoch: 1, committedSequence: 1, committedProgress: 1 }
        : url === `${member}/content?format=${active.format}` && method === 'GET' && exportReadable
          ? { ...common, format: active.format, content: active.content }
          : replies[`${method} ${url}`];
    response.writeHead(payload === undefined ? 404 : 200);
    response.end(JSON.stringify(payload ?? {}));
  });
  await new Promise<void>((ready) => {
    server.listen(0, '127.0.0.1', ready);
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Missing HTTP fixture address.');
  const env = { SHELF_CONFIG_DIR: directory, SHELF_TOKEN: 'token-secret' };
  const client = new Client({ name: 'shelf-cli-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/index.js', import.meta.url)), 'mcp', 'serve'],
    cwd: directory,
    env,
  });
  try {
    expect(
      await runCli(
        [
          'node',
          'shelf',
          'profiles',
          'set',
          'default',
          '--url',
          `http://127.0.0.1:${address.port}`,
          '--allow-insecure-loopback',
          '--workspace',
          workspaceId,
          '--credential-env',
          'SHELF_TOKEN',
        ],
        { env, stdout: () => {}, stderr: () => {} },
      ),
    ).toBe(0);
    await client.connect(transport);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError ?? false, JSON.stringify(result.content)).toBe(false);
      const [content] = result.content as { text: string }[];
      if (content === undefined) throw new Error('Missing MCP tool result.');
      return JSON.parse(content.text) as unknown;
    };
    const edit = (await client.listTools()).tools.find(({ name }) => name === 'live_edit');
    expect(edit?.description).toContain('"op":"bindRange"');
    expect(edit?.description).toContain('"text":"Review"');
    expect(edit?.inputSchema.properties).toHaveProperty('operations.items.anyOf');
    for (const example of examples) {
      active = example;
      const { liveType, operations, format, content } = example;
      const create = {
        liveType,
        title: 'Working draft',
        description: 'MCP test',
        idempotencyKey: `create-${liveType}`,
      };
      expect(await call('live_create', create)).toMatchObject({ artifactId, liveType });
      expect(requests.at(-1)).toEqual({
        url: path,
        method: 'POST',
        body: { ...create, workspaceId },
      });
      const args = { liveType, operations, idempotencyKey: 'first-edit' };
      expect(await call('live_edit', { artifactId, ...args })).toMatchObject({
        committedProgress: 1,
      });
      expect(requests.at(-1)).toEqual({ url: `${member}/edits`, method: 'POST', body: args });
      expect(await call('live_read', { artifactId, format })).toEqual({
        ...common,
        format,
        content,
      });
    }
    const operationArgs = { operations: active.operations, idempotencyKey: 'infer' };
    expect(await call('live_edit', { artifactId, ...operationArgs })).toMatchObject({
      committedProgress: 1,
    });
    expect(requests.at(-1)?.body).toEqual(operationArgs);
    expect(await call('live_show', { artifactId })).toEqual(showResult);
    expect(await call('live_slots_list', { artifactId })).toEqual(slotList);
    const slotArgs = { artifactId, slotName: 'revenue' };
    expect(await call('live_slots_show', slotArgs)).toEqual(slotShow);
    expect(
      await call('live_slots_versions', { ...slotArgs, limit: 1, cursor: 'version_page' }),
    ).toEqual(versionPage);
    expect(
      await call('live_slots_rows', { ...slotArgs, version: 3, limit: 2, cursor: 'row_page' }),
    ).toEqual(rowPage);
    expect(await call('artifacts_list', { kind: 'live', liveType: 'sheet' })).toMatchObject({
      items: [],
    });
    const profileOrigin = `http://127.0.0.1:${address.port}`;
    const protectedUrl = profileOrigin + protectedShare.url;
    expect(await call('shares_defaults', { artifactId })).toMatchObject({
      protected: { url: protectedUrl },
      public: { url: `${profileOrigin}/s/PublicCode12` },
    });
    const input = { accessType: 'protected', target: { mode: 'latest' } };
    expect(
      await call('shares_create', { artifactId, input, idempotencyKey: 'create-share' }),
    ).toMatchObject({ url: protectedUrl });
    expect(requests.at(-1)?.body).toEqual(input);
    expect(await call('shares_list', { limit: 1, cursor: 'shares_page' })).toMatchObject({
      items: [{ url: protectedUrl }],
      nextCursor: 'next',
    });
    const mismatched = await client.callTool({
      name: 'live_edit',
      arguments: {
        artifactId,
        liveType: 'board',
        operations: examples[0]?.operations,
        idempotencyKey: 'wrong-kind',
      },
    });
    expect(mismatched).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'INVALID_REQUEST' } },
    });
    expect(requests.at(-1)?.body).toHaveProperty('liveType', 'board');
    const beforeSlotSet = requests.length;
    const rejectedSlot = await client.callTool({
      name: 'live_slots_set',
      arguments: { artifactId, ...declaration, staleAfter: 59 },
    });
    expect(rejectedSlot).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'INVALID_REQUEST' } },
    });
    expect(requests).toHaveLength(beforeSlotSet);
    expect(await call('live_slots_set', { artifactId, ...declaration })).toMatchObject({
      slot: { ...declaration, updatedAt: '2026-11-30T00:00:00.000Z', stale: true },
    });
    expect(requests.at(-1)?.body).toEqual({
      schema: declaration.schema,
      mode: declaration.mode,
      staleAfter: 60,
    });
    await call('live_slots_set', { artifactId, ...declaration, staleAfter: null });
    expect(requests.at(-1)?.body).toMatchObject({ staleAfter: null });
    expect(await call('live_unlock', { artifactId })).toMatchObject({ editMode: 'open' });
    expect(requests.at(-1)?.body).toEqual({ editMode: 'open' });
    expect(await call('live_history', { artifactId })).toEqual(history);
    const output = join(await realpath(directory), 'sheet.csv');
    const exportCsv = { artifactId, format: 'csv', output: 'sheet.csv' };
    expect(await call('live_export', exportCsv)).toMatchObject({
      output,
      byteCount: 8,
      mediaType: 'text/csv',
    });
    expect(await readFile(output, 'utf8')).toBe('revenue\n');
    const outside = await temporaryDir();
    const outsideFile = join(outside, 'protected.csv');
    await writeFile(outsideFile, 'keep');
    await symlink(outside, join(directory, 'outside'), 'junction');
    exportReadable = false;
    const requestsBeforeRejection = requests.length;
    for (const rejectedPath of [
      outsideFile,
      '../escape.csv',
      'outside/protected.csv',
      'sheet.csv',
    ]) {
      const rejected = await client.callTool({
        name: 'live_export',
        arguments: { ...exportCsv, output: rejectedPath },
      });
      expect(rejected).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'INVALID_REQUEST' } },
      });
    }
    expect(requests).toHaveLength(requestsBeforeRejection);
    expect(await readFile(outsideFile, 'utf8')).toBe('keep');
    exportReadable = true;
    const privateFile = join(directory, '.private.csv');
    await writeFile(privateFile, 'keep');
    const privateDir = join(directory, '.private');
    await mkdir(privateDir);
    await symlink(privateDir, join(directory, 'alias'), 'junction');
    await symlink(output, join(directory, 'linked.csv'), 'file');
    const requestsBeforeOverwrite = requests.length;
    for (const rejectedPath of [
      '.private.csv',
      '.private/report.csv',
      'alias/report.csv',
      'linked.csv',
    ]) {
      expect(
        await client.callTool({
          name: 'live_export',
          arguments: { ...exportCsv, output: rejectedPath, overwrite: true },
        }),
      ).toMatchObject({
        isError: true,
        structuredContent: { error: { code: 'INVALID_REQUEST' } },
      });
    }
    expect(requests).toHaveLength(requestsBeforeOverwrite);
    expect(await readFile(privateFile, 'utf8')).toBe('keep');
    expect(await realpath(join(directory, 'linked.csv'))).toBe(output);
    await writeFile(output, 'old content');
    await call('live_export', { ...exportCsv, overwrite: true });
    expect(await readFile(output, 'utf8')).toBe('revenue\n');
    const docx = join(await realpath(directory), 'doc.docx');
    const requestsBeforeDocx = requests.length;
    expect(await call('live_export', { artifactId, format: 'docx', output: docx })).toMatchObject({
      output: docx,
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    expect(await readFile(docx, 'utf8')).toBe('PK docx fixture');
    expect(requests.slice(requestsBeforeDocx)).toEqual([
      { url: `${member}/export?format=docx`, method: 'GET', body: {} },
    ]);
  } finally {
    await client.close();
    await transport.close();
    await new Promise<void>((done) => {
      server.close(() => done());
    });
  }
}, 15_000);
