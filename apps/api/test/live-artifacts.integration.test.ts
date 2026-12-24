import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { LIVE_CONTENT_RESPONSE_BYTES } from '@shelf/contracts';
import { AuthorizationDeniedError, createOpaqueId } from '@shelf/core';
import {
  createPostgresDatabase,
  createPostgresLiveArtifacts,
  migratePostgresToLatest,
  PostgresRevisionRepository,
} from '@shelf/postgres';
import type { FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// XLSX imports run the compiled sheet worker in a Node worker thread.
import { createShelfApp } from '../dist/app.js';
import { createLiveContentRegistry } from '../dist/live/content/registry.js';

const adminUrl = process.env.SHELF_TEST_POSTGRES_URL;
const suite = adminUrl === undefined ? describe.skip : describe;
const createPath = '/api/v1/live/artifacts';
const workspace = { installationId: 'installation-live-test', workspaceId: 'workspace-live-test' };
const owner = { installationId: workspace.installationId, actorId: 'owner' };
const createBody = {
  workspaceId: workspace.workspaceId,
  liveType: 'data',
  title: 'Report',
  description: 'Live revenue report',
};
const declaration = {
  schema: {
    type: 'object',
    properties: { count: { type: 'integer' } },
    required: ['count'],
    additionalProperties: false,
  },
  mode: 'append',
  rowCap: 2,
};

suite('live artifact HTTP routes with PostgreSQL', () => {
  const name = `shelf_u5b_${randomBytes(8).toString('hex')}`;
  const target = new URL(adminUrl ?? 'postgresql://localhost/postgres');
  target.pathname = `/${name}`;
  const admin = new Pool({ connectionString: adminUrl });
  const database = createPostgresDatabase({ connectionString: target.toString() });
  const artifacts = createPostgresLiveArtifacts(database, (transaction) => ({
    async sealInitial(input) {
      if (input.title === 'Fail seal') throw new Error('fixture seal failure');
      const revisionId = createOpaqueId('rev');
      const now = new Date();
      await transaction
        .insertInto('shelf_revisions')
        .values({
          revision_id: revisionId,
          installation_id: workspace.installationId,
          workspace_id: input.workspaceId,
          artifact_id: input.artifactId,
          // The database accepts live revision kinds before the catalog types do.
          kind: 'live' as 'file',
          revision_number: '1',
          content_id: 'fixture-object',
          content_hash: `sha256:${'0'.repeat(64)}`,
          byte_count: '1',
          total_byte_count: '1',
          file_count: 1,
          original_file_name: 'fixture.json',
          media_type: 'application/vnd.shelf.live-snapshot+json',
          provenance_classification: 'direct-publish',
          actor_id: input.actorId,
          operation: 'file.publish',
          publisher_metadata: { title: input.title, description: input.description },
          source_revision_id: null,
          created_at: now,
        })
        .execute();
      return { revisionId };
    },
  }));
  let stagingRoot: string;
  let app: FastifyInstance;
  let sheetsApp: FastifyInstance;
  let created = false;
  let markdown = '';
  let readClock: Date | undefined;

  beforeAll(async () => {
    await admin.query(`create database ${name}`);
    created = true;
    await migratePostgresToLatest(database);
    await database
      .insertInto('shelf_actors')
      .values({
        actor_id: owner.actorId,
        installation_id: workspace.installationId,
        actor_kind: 'service',
        actor_name: 'Fixture',
        auth_user_id: null,
        created_by_actor_id: null,
        created_at: new Date(),
        disabled_at: null,
      })
      .execute();
    await database
      .insertInto('shelf_workspaces')
      .values({
        installation_id: workspace.installationId,
        workspace_id: workspace.workspaceId,
        created_by_actor_id: owner.actorId,
        created_at: new Date(),
        deleted_at: null,
        deleted_by_actor_id: null,
      })
      .execute();
    stagingRoot = await mkdtemp(join(tmpdir(), 'shelf-live-http-'));
    const revisionRepository = new PostgresRevisionRepository(database);
    const content = createLiveContentRegistry();
    content.register('doc', {
      async read(settings) {
        return {
          apiVersion: 'v1',
          artifactId: settings.artifactId,
          format: 'markdown',
          content: markdown,
        };
      },
      async edit() {
        throw new Error('Unexpected document edit.');
      },
    });
    function makeApp(sheetsEnabled: boolean) {
      return createShelfApp({
        stagingRoot,
        revisionRepository,
        shareClock: () => readClock ?? new Date(),
        authenticator: {
          async authenticate(request) {
            const role = request.headers.authorization;
            if (role === undefined) return undefined;
            return {
              ...owner,
              actorId: role,
              authenticationMethod: role === 'human' ? 'human-session' : 'access-credential',
            };
          },
        },
        authorizer: {
          async authorize(grant) {
            const allowed =
              grant.workspaceId === workspace.workspaceId &&
              {
                human: ['file.publish', 'revision.read'],
                editor: ['live.edit', 'revision.read'],
                feeder: ['live.push'],
                viewer: ['revision.read'],
              }[grant.actorId]?.includes(grant.action);
            if (!allowed) throw new AuthorizationDeniedError();
          },
        },
        liveArtifacts: {
          persistence: artifacts,
          content,
          sheetsEnabled,
          boardEnabled: sheetsEnabled,
        },
      });
    }
    app = await makeApp(false);
    sheetsApp = await makeApp(true);
  }, 20_000);

  afterAll(async () => {
    try {
      await app?.close();
      await sheetsApp?.close();
      await database.destroy();
      if (stagingRoot !== undefined) await rm(stagingRoot, { recursive: true, force: true });
      if (created) await admin.query(`drop database ${name} with (force)`);
    } finally {
      await admin.end();
    }
  });

  const headers = (authorization: string) => ({ authorization });

  async function create(input: Record<string, unknown> = {}, targetApp = app) {
    const response = await targetApp.inject({
      method: 'POST',
      url: createPath,
      headers: headers('editor'),
      payload: { ...createBody, ...input },
    });
    expect(response.statusCode).toBe(201);
    return response.json<{ artifactId: string }>().artifactId;
  }

  it('applies the response budget to decoded JSON when the client accepts gzip', async () => {
    const artifactId = await create({ liveType: 'doc' });
    const limit = LIVE_CONTENT_RESPONSE_BYTES.markdown;
    const request = {
      method: 'GET' as const,
      url: `${createPath}/${artifactId}/content?format=markdown`,
      headers: { ...headers('viewer'), 'accept-encoding': 'gzip' },
    };
    Object.assign(LIVE_CONTENT_RESPONSE_BYTES, { markdown: 2048 });
    try {
      markdown = 'x'.repeat(1200);
      const allowed = await app.inject(request);
      expect(allowed.statusCode).toBe(200);
      expect(allowed.headers['content-encoding']).toBe('gzip');
      expect(JSON.parse(gunzipSync(allowed.rawPayload).toString())).toMatchObject({
        content: markdown,
      });

      markdown = 'x'.repeat(2048);
      const rejected = await app.inject(request);
      expect(rejected.statusCode).toBe(413);
      expect(rejected.json()).toMatchObject({ error: { code: 'LIVE_STATE_TOO_LARGE' } });
    } finally {
      Object.assign(LIVE_CONTENT_RESPONSE_BYTES, { markdown: limit });
    }
  });

  it('authenticates create, validates slots and rolls back a failed initial seal', async () => {
    async function post(payload: Record<string, unknown>, role?: string) {
      return app.inject({
        method: 'POST',
        url: createPath,
        headers: role === undefined ? {} : headers(role),
        payload,
      });
    }
    expect((await post(createBody)).statusCode).toBe(401);
    expect((await post(createBody, 'feeder')).statusCode).toBe(403);
    expect((await post({ ...createBody, title: ' ' }, 'editor')).statusCode).toBe(400);
    const slot = { slotName: 'revenue', ...declaration };
    expect((await post({ ...createBody, slots: [slot, slot] }, 'editor')).statusCode).toBe(400);
    expect(
      (await post({ ...createBody, title: 'Fail seal', slots: [slot] }, 'editor')).statusCode,
    ).toBe(500);
    expect(
      await database
        .selectFrom('shelf_artifacts')
        .select('artifact_id')
        .where('name', '=', 'Fail seal')
        .execute(),
    ).toEqual([]);
    const id = await create({ slots: [slot] });
    expect(
      await artifacts.repositories.getSlot({ artifactId: id, slotName: 'revenue' }),
    ).toMatchObject(slot);
    expect(
      await database
        .selectFrom('shelf_artifacts')
        .select('latest_revision_id')
        .where('artifact_id', '=', id)
        .executeTakeFirst(),
    ).toMatchObject({ latest_revision_id: expect.stringMatching(/^rev_/u) });
  });

  it('authenticates live create and slot push before parsing JSON', async () => {
    const artifactId = await create();
    const malformed = (url: string, role?: string) =>
      app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json', ...(role ? headers(role) : {}) },
        payload: '{',
      });
    for (const url of [createPath, `${createPath}/${artifactId}/slots/metrics/versions`]) {
      expect((await malformed(url)).json()).toMatchObject({
        error: { code: 'AUTHENTICATION_REQUIRED' },
      });
      expect((await malformed(url, 'editor')).statusCode).toBe(400);
    }
  });

  it('keeps the slot limits that a new declaration omits', async () => {
    const { schema, mode } = declaration;
    const artifactId = await create({ slots: [{ slotName: 'declared', schema, mode }] });
    const reader = new Pool({ connectionString: target.toString() });
    const { rows } = await reader.query(
      'select row_cap, retain_versions from shelf_live_slots where artifact_id = $1',
      [artifactId],
    );
    await reader.end();
    expect(rows).toEqual([{ row_cap: 10_000, retain_versions: 50 }]);
    const url = `${createPath}/${artifactId}/slots/limits`;
    const set = async (limits: { rowCap?: number; retainVersions?: number }) => {
      const response = await app.inject({
        method: 'PUT',
        url,
        headers: headers('editor'),
        payload: { schema, mode, ...limits },
      });
      expect(response.statusCode).toBe(200);
      return response.json<{ slot: Record<string, unknown> }>().slot;
    };
    expect(await set({})).toMatchObject({ rowCap: 10_000, retainVersions: 50 });
    expect(await set({ rowCap: 20, retainVersions: 500 })).toMatchObject({
      rowCap: 20,
      retainVersions: 500,
    });
    expect(await set({})).toMatchObject({ rowCap: 20, retainVersions: 500 });
    expect(await set({ rowCap: 30 })).toMatchObject({ rowCap: 30, retainVersions: 500 });
  });

  it('appends valid rows after the schema becomes stricter than the stored rows', async () => {
    const artifactId = await create({ slots: [{ slotName: 'revenue', ...declaration }] });
    const url = `${createPath}/${artifactId}/slots/revenue`;
    const push = (idempotencyKey: string, count: number) =>
      app.inject({
        method: 'POST',
        url: `${url}/versions`,
        headers: headers('feeder'),
        payload: { idempotencyKey, rows: [{ count }] },
      });
    expect((await push('first', 1)).statusCode).toBe(200);
    const stricter = await app.inject({
      method: 'PUT',
      url,
      headers: headers('editor'),
      payload: {
        ...declaration,
        schema: { ...declaration.schema, properties: { count: { type: 'integer', minimum: 10 } } },
      },
    });
    expect(stricter.statusCode).toBe(200);
    const invalid = await push('invalid', 2);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: { details: [{ field: 'rows/0/count' }] } });
    expect((await push('second', 12)).statusCode).toBe(200);
    const read = await app.inject({ method: 'GET', url, headers: headers('viewer') });
    expect(read.json()).toMatchObject({ version: 2, rows: [{ count: 1 }, { count: 12 }] });
  });

  it('serves the committed timestamp and revalidates freshness as time and data change', async () => {
    const artifactId = await create({
      slots: [{ slotName: 'revenue', ...declaration, staleAfter: 60 }],
    });
    const url = `${createPath}/${artifactId}/slots/revenue`;
    const read = (tag?: string) =>
      app.inject({
        method: 'GET',
        url,
        headers: { ...headers('viewer'), ...(tag === undefined ? {} : { 'if-none-match': tag }) },
      });
    const push = (idempotencyKey: string, count: number) =>
      app.inject({
        method: 'POST',
        url: `${url}/versions`,
        headers: headers('feeder'),
        payload: { idempotencyKey, rows: [{ count }] },
      });
    const set = (staleAfter?: number | null) =>
      app.inject({
        method: 'PUT',
        url,
        headers: headers('editor'),
        payload: { ...declaration, ...(staleAfter === undefined ? {} : { staleAfter }) },
      });
    expect((await read()).json()).toMatchObject({
      version: null,
      updatedAt: null,
      staleAfter: 60,
      stale: false,
    });
    expect((await set(59)).statusCode).toBe(400);
    expect((await set(7_776_001)).statusCode).toBe(400);
    const first = await push('first', 1);
    expect(first.statusCode).toBe(200);
    const { updatedAt } = first.json<{ updatedAt: string }>();
    expect((await read()).json()).toMatchObject({
      version: 1,
      updatedAt,
      staleAfter: 60,
      stale: false,
    });

    // Age the fixture so the real database clock can stamp a fresh second push.
    const oldTime = new Date(Date.parse(updatedAt) - 120_000);
    const fixture = new Pool({ connectionString: target.href });
    try {
      await fixture.query(
        `update shelf_live_slot_versions set created_at = $1
         where artifact_id = $2 and slot_name = 'revenue' and version = 1`,
        [oldTime, artifactId],
      );
    } finally {
      await fixture.end();
    }
    try {
      readClock = new Date(oldTime.getTime() + 60_000);
      const boundary = await read();
      expect(boundary.json()).toMatchObject({ updatedAt: oldTime.toISOString(), stale: false });
      const tag = boundary.headers.etag as string;
      expect((await read(tag)).statusCode).toBe(304);
      readClock = new Date(readClock.getTime() + 1);
      const expired = await read(tag);
      expect(expired.statusCode).toBe(200);
      expect(expired.json()).toMatchObject({ updatedAt: oldTime.toISOString(), stale: true });
      expect((await set()).json()).toMatchObject({ slot: { staleAfter: 60, stale: true } });
      expect((await set(180)).json()).toMatchObject({ slot: { staleAfter: 180, stale: false } });
      expect((await set(60)).json()).toMatchObject({ slot: { staleAfter: 60, stale: true } });

      const second = await push('second', 2);
      expect(second.statusCode).toBe(200);
      const newTime = second.json<{ updatedAt: string }>().updatedAt;
      expect(Date.parse(newTime)).toBeGreaterThan(readClock.getTime());
      readClock = new Date(newTime);
      expect((await read()).json()).toMatchObject({ version: 2, updatedAt: newTime, stale: false });
      expect((await push('first', 1)).json()).toMatchObject({
        version: 1,
        replayed: true,
        updatedAt: oldTime.toISOString(),
        stale: true,
      });
      expect((await set(null)).json()).toMatchObject({ slot: { staleAfter: null, stale: false } });
      expect((await read()).json()).toMatchObject({
        version: 2,
        updatedAt: newTime,
        staleAfter: null,
        stale: false,
      });
    } finally {
      readClock = undefined;
    }
  });

  it('passes a 10 MiB decoded workbook through to XLSX archive validation', async () => {
    const response = await sheetsApp.inject({
      method: 'POST',
      url: createPath,
      headers: headers('editor'),
      payload: {
        ...createBody,
        liveType: 'sheet',
        importContent: {
          format: 'xlsx',
          content: Buffer.alloc(10 * 1024 * 1024).toString('base64'),
        },
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: {
        code: 'INVALID_REQUEST',
        message: expect.stringContaining('The XLSX archive is invalid'),
      },
    });
  }, 15_000);

  it.each(['board', 'sheet'])('gates %s creation by configuration', async (liveType) => {
    const response = await app.inject({
      method: 'POST',
      url: createPath,
      headers: headers('editor'),
      payload: { ...createBody, liveType },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({
      error: { code: 'LIVE_TYPE_UNAVAILABLE', retryable: false },
    });
    const id = await create({ liveType }, sheetsApp);
    expect(await artifacts.repositories.getSettings(id)).toMatchObject({ liveType });
  });

  it('rejects unsupported schema keywords in top-level and nested slot declarations', async () => {
    const artifactId = await create();
    const url = `${createPath}/${artifactId}/slots/revenue`;
    for (const schema of [
      { type: 'object', $id: 123 },
      { type: 'object', patternProperties: { count: { type: 'integer' } } },
      { type: 'object', properties: { label: { type: 'string', pattern: '^item' } } },
      { type: 'object', properties: { label: { type: 'string', format: 'email' } } },
      {
        type: 'object',
        properties: { count: { $ref: '#/properties/other' }, other: { type: 'integer' } },
      },
    ]) {
      const response = await app.inject({
        method: 'PUT',
        url,
        headers: headers('editor'),
        payload: { mode: 'replace', schema },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        error: { code: 'INVALID_REQUEST', details: [{ field: 'schema' }] },
      });
    }
    expect(
      await artifacts.repositories.getSlot({ artifactId, slotName: 'revenue' }),
    ).toBeUndefined();
  });

  it('reads settings, restricts edit mode, and keeps feeder pushes available when locked', async () => {
    const artifactId = await create();
    const root = `${createPath}/${artifactId}`;
    const slot = `${root}/slots/revenue`;
    const read = (role: string) =>
      app.inject({ method: 'GET', url: `${root}/settings`, headers: headers(role) });
    const lock = (role: string) =>
      app.inject({
        method: 'POST',
        url: `${root}/edit-mode`,
        headers: headers(role),
        payload: { editMode: 'locked' },
      });
    const declare = (role: string, payload = declaration) =>
      app.inject({ method: 'PUT', url: slot, headers: headers(role), payload });
    expect((await read('feeder')).statusCode).toBe(403);
    expect((await read('viewer')).json()).toMatchObject({
      artifactId,
      liveType: 'data',
      editMode: 'open',
      epoch: 1,
    });
    expect((await lock('viewer')).statusCode).toBe(403);
    expect((await lock('human')).json()).toMatchObject({ artifactId, editMode: 'locked' });
    expect((await read('viewer')).json()).toMatchObject({ editMode: 'locked' });
    expect((await declare('human')).json()).toMatchObject({
      error: { code: 'LIVE_ARTIFACT_LOCKED' },
    });
    expect((await declare('feeder')).statusCode).toBe(403);
    expect(
      (await declare('editor', { ...declaration, schema: { type: 'invalid' } })).statusCode,
    ).toBe(400);
    expect((await declare('editor')).json()).toMatchObject({
      slot: { slotName: 'revenue', ...declaration },
    });

    const push = (payload: Record<string, unknown>, role = 'feeder') =>
      app.inject({ method: 'POST', url: `${slot}/versions`, headers: headers(role), payload });
    expect(
      (await push({ rows: [{ count: 1 }], idempotencyKey: 'locked-human' }, 'human')).json(),
    ).toMatchObject({ error: { code: 'LIVE_ARTIFACT_LOCKED' } });
    expect((await push({ rows: [{ count: 1 }] })).statusCode).toBe(400);
    expect(
      (await push({ rows: [{ count: 1 }], idempotencyKey: 'first' }, 'viewer')).statusCode,
    ).toBe(403);
    expect(
      (await push({ rows: [{ count: 'wrong' }], idempotencyKey: 'invalid' })).json(),
    ).toMatchObject({ error: { code: 'INVALID_REQUEST', details: [{ field: 'rows/0/count' }] } });
    expect((await push({ rows: [{ count: 1 }], idempotencyKey: 'first' })).json()).toMatchObject({
      version: 1,
      rowCount: 1,
      replayed: false,
    });
    expect(
      (await push({ rows: [{ count: 2 }], idempotencyKey: 'second' }, 'editor')).json(),
    ).toMatchObject({ version: 2, rowCount: 2, replayed: false });
    expect((await push({ rows: [{ count: 3 }], idempotencyKey: 'third' })).statusCode).toBe(400);
    expect((await push({ rows: [{ count: 2 }], idempotencyKey: 'first' })).statusCode).toBe(409);
    expect((await push({ rows: [{ count: 1 }], idempotencyKey: 'first' })).json()).toMatchObject({
      version: 1,
      rowCount: 1,
      replayed: true,
    });
    expect(
      await artifacts.repositories.readSlotVersion({ artifactId, slotName: 'revenue' }),
    ).toMatchObject({ payload: { inlineRows: [{ count: 1 }, { count: 2 }] } });
  });

  it('stores payloads above the inline cutoff and rejects payloads past the request cap', async () => {
    const artifactId = await create({
      slots: [{ slotName: 'large', schema: { type: 'object' }, mode: 'replace' }],
    });
    const push = (length: number, key: string) =>
      app.inject({
        method: 'POST',
        url: `${createPath}/${artifactId}/slots/large/versions`,
        headers: headers('feeder'),
        payload: { rows: [{ value: 'a'.repeat(length) }], idempotencyKey: key },
      });
    expect((await push(256 * 1024, 'large')).statusCode).toBe(200);
    expect(
      await artifacts.repositories.readSlotVersion({ artifactId, slotName: 'large' }),
    ).toMatchObject({
      version: 1,
      payload: { byteCount: 262158, contentId: expect.any(String) },
    });
    expect((await push(11 * 1024 * 1024, 'too-big')).statusCode).toBe(400);
  });
});
