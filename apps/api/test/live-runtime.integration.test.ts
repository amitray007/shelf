import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import {
  AuthFirstYjsProvider,
  YJS_EPOCH_CHANGED_CLOSE_CODE,
} from '../src/live/engines/yjs/provider.js';
import { createShelfServer } from '../src/server.js';
import { loadShelfServerConfig } from '../src/server-config.js';

const adminUrl = process.env.SHELF_TEST_POSTGRES_URL;
const exec = promisify(execFile);
const cwd = resolve(import.meta.dirname, '../../..');

function connect(origin: string, artifactId: string, ticket: string) {
  const document = new Y.Doc();
  const closeCodes: number[] = [];
  const saved: string[] = [];
  const websocket = new HocuspocusProviderWebsocket({
    url: `${origin.replace('http:', 'ws:')}/api/v1/live/connect`,
    autoConnect: false,
    maxAttempts: 1,
    WebSocketPolyfill: class extends WebSocket {
      constructor(url: string) {
        super(url, { origin: 'http://127.0.0.1' });
      }
    },
  });
  const provider = new AuthFirstYjsProvider({
    document,
    name: artifactId,
    token: ticket,
    websocketProvider: websocket,
    onStateless: ({ payload }) => saved.push(payload),
    onClose: ({ event }) => {
      closeCodes.push(event.code);
      websocket.disconnect();
    },
  });
  provider.attach();
  void websocket.connect().catch(() => undefined);
  return {
    document,
    provider,
    closeCodes,
    saved,
    dispose() {
      provider.destroy();
      websocket.destroy();
      document.destroy();
    },
  };
}

function addParagraph(document: Y.Doc, value: string) {
  const paragraph = new Y.XmlElement('paragraph');
  const text = new Y.XmlText();
  text.insert(0, value);
  paragraph.insert(0, [text]);
  document.getXmlFragment('default').push([paragraph]);
}

it.skipIf(adminUrl === undefined)(
  'drives live edits, restore, offline sealing and backup through production wiring',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'shelf-live-runtime-'));
    const suffix = randomBytes(8).toString('hex');
    const database = `shelf_live_runtime_${suffix}`;
    const restoredDatabase = `${database}_restored`;
    const admin = new Pool({ connectionString: adminUrl });
    const url = new URL(adminUrl as string);
    url.pathname = `/${database}`;
    const origin = 'http://127.0.0.1';
    const environment = {
      ...process.env,
      DATABASE_URL: url.href,
      SHELF_STORAGE_DRIVER: 'local',
      SHELF_STORAGE_LOCAL_ROOT: join(root, 'content'),
      SHELF_INSTALLATION_ID: 'installation-main',
      SHELF_AUTH_BASE_URL: origin,
      SHELF_AUTH_SECRET: 'runtime-live-auth-secret-at-least-32-characters',
      SHELF_SHARE_SIGNING_KEY: 'runtime-live-share-key-at-least-32-characters',
      SHELF_PRIVACY_KEY: 'runtime-live-privacy-key-at-least-32-characters',
    };
    const runAdmin = async (args: string[], env = environment) => {
      const { stdout } = await exec(process.execPath, ['apps/api/dist/operator/cli.js', ...args], {
        cwd,
        env,
      });
      return JSON.parse(stdout) as Record<string, unknown>;
    };
    const peers: ReturnType<typeof connect>[] = [];
    const server = await createShelfServer(
      { ...(await loadShelfServerConfig(environment)), port: 0 },
      { grouping: { idleMs: 800 } },
    );
    try {
      await admin.query(`create database ${database}`);
      await admin.query(`create database ${restoredDatabase}`);
      await runAdmin(['migrate']);
      const passwordFile = join(root, 'owner-password');
      await writeFile(passwordFile, 'runtime-live-owner-password', { mode: 0o600 });
      await runAdmin([
        'owner',
        'bootstrap',
        '--email',
        'owner@example.test',
        '--name',
        'Owner',
        '--password-file',
        passwordFile,
        '--grant',
        'workspace-main:file.publish',
        '--grant',
        'workspace-main:live.edit',
        '--grant',
        'workspace-main:revision.read',
      ]);
      const credential = await runAdmin([
        'credential',
        'issue',
        '--name',
        'Live Operator',
        '--grant',
        'workspace-main:live.edit',
        '--grant',
        'workspace-main:revision.read',
      ]);
      const baseUrl = await server.start();
      const cli = async (args: string[]) => {
        const { stdout } = await exec(
          process.execPath,
          ['apps/cli/dist/index.js', ...args, '--url', baseUrl, '--allow-insecure-loopback'],
          {
            cwd,
            env: { ...environment, SHELF_TOKEN: String(credential.token) },
          },
        );
        return JSON.parse(stdout) as Record<string, unknown>;
      };
      const create = (type: string, ...args: string[]) =>
        cli([
          'live',
          'create',
          '--workspace',
          'workspace-main',
          '--type',
          type,
          '--title',
          `Test ${type}`,
          '--description',
          'Live integration test',
          ...args,
        ]);
      const { artifactId } = await create('doc');
      const artifact = String(artifactId);
      const history = async () =>
        (await cli(['artifacts', 'history', '--artifact', artifact])).items as {
          revisionId: string;
          kind: string;
        }[];
      const initial = (await history())[0];
      expect(initial?.kind).toBe('live');
      expect(await cli(['artifacts', 'show', '--artifact', artifact])).toMatchObject({
        kind: 'live',
        liveType: 'doc',
      });
      const attach = async () => {
        const response = await fetch(`${baseUrl}/api/v1/live/tickets`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${String(credential.token)}`,
          },
          body: JSON.stringify({ artifactId, engine: 'yjs', permission: 'edit' }),
        });
        expect(response.status).toBe(200);
        const { ticket } = (await response.json()) as { ticket: string };
        const peer = connect(baseUrl, artifact, ticket);
        peers.push(peer);
        await vi.waitFor(() => expect(peer.provider.synced).toBe(true), { timeout: 4_000 });
        return peer;
      };
      const first = await attach();
      const second = await attach();
      addParagraph(first.document, 'Committed paragraph');
      await vi.waitFor(() =>
        expect(second.document.getXmlFragment('default').toString()).toBe(
          '<paragraph>Committed paragraph</paragraph>',
        ),
      );
      await vi.waitFor(() => expect(first.saved).toContain('saved: 1'));
      await vi.waitFor(async () => expect(await history()).toHaveLength(2), { timeout: 4_000 });
      const restoreArgs = [
        'live',
        'restore',
        '--artifact',
        artifact,
        '--revision',
        String(initial?.revisionId),
        '--idempotency-key',
        'restore-initial',
      ];
      const restored = await cli(restoreArgs);
      expect(restored).toMatchObject({ epoch: 2, previousEpoch: 1 });
      expect(await cli(restoreArgs)).toEqual(restored);
      await vi.waitFor(() => {
        expect(first.closeCodes).toContain(YJS_EPOCH_CHANGED_CLOSE_CODE);
        expect(second.closeCodes).toContain(YJS_EPOCH_CHANGED_CLOSE_CODE);
      });
      const fresh = await attach();
      const freshSecond = await attach();
      expect(fresh.document.getXmlFragment('default').length).toBe(0);
      expect(freshSecond.document.getXmlFragment('default').length).toBe(0);
      const slots = join(root, 'slots.json');
      const rows = join(root, 'rows.json');
      await writeFile(
        slots,
        JSON.stringify([{ slotName: 'revenue', mode: 'replace', schema: { type: 'object' } }]),
      );
      await writeFile(rows, JSON.stringify([{ cents: 123 }]));
      const data = await create('data', '--slots', slots);
      expect(
        await cli([
          'live',
          'push',
          '--artifact',
          String(data.artifactId),
          '--slot',
          'revenue',
          '--file',
          rows,
          '--idempotency-key',
          'push-revenue',
        ]),
      ).toMatchObject({ version: 1, rowCount: 1 });

      const offline = ['--confirm-offline', 'installation-main'];
      await expect(runAdmin(['live', 'seal-all', ...offline])).rejects.toMatchObject({
        stderr: expect.stringContaining('Stop the Shelf API'),
      });
      addParagraph(fresh.document, 'Before drain');
      await vi.waitFor(() => expect(fresh.saved).toContain('saved: 1'));
      await server.close();
      expect(await runAdmin(['live', 'seal-all', ...offline])).toMatchObject({
        status: 'sealed',
        revisionIds: [expect.any(String)],
      });

      const backup = join(root, 'backup');
      const created = await runAdmin(['backup', 'create', '--output', backup, ...offline]);
      expect(created.status).toBe('created');
      url.pathname = `/${restoredDatabase}`;
      const restoredEnv = {
        ...environment,
        DATABASE_URL: url.href,
        SHELF_STORAGE_LOCAL_ROOT: join(root, 'restored'),
      };
      expect(
        await runAdmin(['backup', 'restore', '--from', backup, ...offline], restoredEnv),
      ).toMatchObject({ status: 'restored', referencedContent: created.referencedContent });
      expect(await runAdmin(['reconcile', 'scan'], restoredEnv)).toMatchObject({
        summary: {
          healthyReferenced: created.referencedContent,
          missingReferenced: 0,
        },
      });
    } finally {
      for (const peer of peers) peer.dispose();
      await server.close();
      await admin.query(`drop database if exists ${restoredDatabase} with (force)`);
      await admin.query(`drop database if exists ${database} with (force)`);
      await admin.end();
      await rm(root, { recursive: true, force: true });
    }
  },
  35_000,
);
