import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

import { runCli } from '../../cli/src/index.js';
import { createShelfApp } from '../src/app.js';
import { evaluateSheet } from '../src/live/sheets/evaluation.js';

const { workerStarted } = vi.hoisted(() => ({ workerStarted: vi.fn() }));
vi.mock('node:worker_threads', () => ({
  Worker: class {
    readonly once = vi.fn();
    readonly terminate = vi.fn().mockResolvedValue(0);

    constructor() {
      workerStarted();
    }
  },
}));

it('reports evaluation timeouts as retryable', async () => {
  vi.useFakeTimers();
  try {
    const timedOut = evaluateSheet({ kind: 'evaluate', inputs: [] }).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await timedOut).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
  } finally {
    vi.useRealTimers();
  }
});

it('returns exit 5 from live create when an XLSX import exceeds its deadline', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'shelf-xlsx-timeout-'));
  const input = join(directory, 'sheet.xlsx');
  const create = vi.fn();
  const app = await createShelfApp({
    stagingRoot: directory,
    authenticator: {
      async authenticate() {
        return {
          installationId: 'installation-test',
          actorId: 'actor-test',
          authenticationMethod: 'access-credential',
        };
      },
    },
    authorizer: { async authorize() {} },
    liveArtifacts: {
      sheetsEnabled: true,
      persistence: { create, repositories: {} as never },
    },
  });
  try {
    await writeFile(input, 'PK');
    const started = Promise.withResolvers<undefined>();
    workerStarted.mockImplementationOnce(() => started.resolve(undefined));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stdout = vi.fn();
    const stderr = vi.fn();
    const exit = runCli(
      [
        'node',
        'shelf',
        'live',
        'create',
        '--url',
        'https://shelf.example',
        '--workspace',
        'workspace-test',
        '--type',
        'sheet',
        '--title',
        'Workbook',
        '--description',
        'Import workbook',
        '--from',
        input,
      ],
      {
        env: { SHELF_TOKEN: 'test-token' },
        stdout,
        stderr,
        async fetch(url, request) {
          const response = await app.inject({
            method: 'POST',
            url: new URL(String(url)).pathname,
            headers: Object.fromEntries(new Headers(request?.headers)),
            payload: String(request?.body),
          });
          return new Response(response.body, { status: response.statusCode });
        },
      },
    );
    await Promise.race([
      started.promise,
      exit.then((code) => {
        throw new Error(`CLI exited ${code} before starting the sheet worker.`);
      }),
    ]);
    await vi.advanceTimersByTimeAsync(8_000);

    expect(await exit).toBe(5);
    expect(stdout).not.toHaveBeenCalled();
    expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toMatchObject({
      error: { code: 'INVALID_REQUEST', retryable: false },
    });
    expect(create).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
