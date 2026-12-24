import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  bootstrapShelfOwner,
  CLIENT_ADDRESS_HEADER,
  createAccessCredentialService,
  createDashboardAccessService,
  createHumanAuth,
} from '@shelf/auth';
import { createHtmlPreviewSettingsService } from '@shelf/core';
import {
  createPostgresDatabase,
  migratePostgresToLatest,
  PostgresAuthRepository,
  PostgresHtmlPreviewSettingsRepository,
  PostgresRevisionRepository,
} from '@shelf/postgres';
import { LocalContentStorage } from '@shelf/storage';
import Fastify, { type FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { createShelfApp } from '../src/app.js';
import {
  createHybridAuthenticator,
  createShelfAuthorizer,
  registerHumanAuthRoutes,
} from '../src/auth/runtime.js';
import { createDashboardHtmlPreviewSettings } from '../src/html-preview-settings.js';
import { resolveShelfExportImage } from '../src/live/export-images.js';

const adminConnectionString = process.env.SHELF_TEST_POSTGRES_URL;
const databaseName = `shelf_api_auth_test_${randomBytes(8).toString('hex')}`;
const connectionUrl =
  adminConnectionString === undefined ? undefined : new URL(adminConnectionString);
if (connectionUrl !== undefined) connectionUrl.pathname = `/${databaseName}`;
const connectionString = connectionUrl?.toString() ?? 'postgresql:///shelf_test_not_configured';
let contentRoot: string;

beforeAll(async () => {
  if (adminConnectionString === undefined) return;
  contentRoot = await mkdtemp(join(tmpdir(), 'shelf-auth-integration-'));
  const admin = new Pool({ connectionString: adminConnectionString });
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }
});

afterAll(async () => {
  if (adminConnectionString === undefined) return;
  await rm(contentRoot, { force: true, recursive: true });
  const admin = new Pool({ connectionString: adminConnectionString });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
});

function multipart() {
  const boundary = 'shelf-auth-boundary';
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: [
      `--${boundary}\r\n`,
      'Content-Disposition: form-data; name="file"; filename="README.md"\r\n',
      'Content-Type: text/markdown\r\n\r\n',
      'authenticated shelf',
      `\r\n--${boundary}--\r\n`,
    ].join(''),
  };
}

const describePostgres = adminConnectionString === undefined ? describe.skip : describe;

describePostgres('hybrid HTTP authentication', () => {
  it('uses a scoped bearer for agents and a revocable cookie session for the owner', async () => {
    const database = createPostgresDatabase({ connectionString });
    await migratePostgresToLatest(database);
    const repository = new PostgresAuthRepository(database);
    const credentials = createAccessCredentialService({ repository });
    const humanAuth = createHumanAuth({
      connectionString,
      baseUrl: 'http://127.0.0.1:3000',
      secret: 'test-only-secret-with-more-than-thirty-two-characters',
    });
    const content = new LocalContentStorage({ root: contentRoot });
    const authorizer = createShelfAuthorizer(credentials);
    const revisionRepository = new PostgresRevisionRepository(database);
    const app = await createShelfApp({
      authenticator: createHybridAuthenticator({ humanAuth, credentials, actors: repository }),
      authorizer,
      dashboardAccess: createDashboardAccessService({ repository, credentials }),
      htmlPreviewSettings: createDashboardHtmlPreviewSettings({
        installationId: 'installation-main',
        appOrigin: 'http://127.0.0.1:3000',
        owners: repository,
        settings: createHtmlPreviewSettingsService({
          installationId: 'installation-main',
          appOrigin: 'http://127.0.0.1:3000',
          repository: new PostgresHtmlPreviewSettingsRepository(database),
        }),
      }),
      humanAuth,
      contentStore: content,
      contentReader: content,
      revisionRepository,
    });
    onTestFinished(() => close(app, humanAuth.close, database.destroy.bind(database)));

    const publicSignUp = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-up/email',
      headers: { origin: 'http://127.0.0.1:3000' },
      payload: {
        email: 'owner@example.test',
        name: 'Shelf Owner',
        password: 'correct horse battery staple',
      },
    });
    expect(publicSignUp.statusCode).toBe(400);
    const owner = await bootstrapShelfOwner({
      humanAuth,
      actors: repository,
      installationId: 'installation-main',
      actorName: 'Shelf Owner',
      identity: {
        email: 'owner@example.test',
        name: 'Shelf Owner',
        password: 'correct horse battery staple',
      },
      grants: [
        { workspaceId: 'workspace-main', action: 'file.publish' },
        { workspaceId: 'workspace-main', action: 'revision.read' },
      ],
    });
    const signIn = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: { origin: 'http://127.0.0.1:3000' },
      payload: {
        email: 'owner@example.test',
        password: 'correct horse battery staple',
      },
    });
    expect(signIn.statusCode).toBe(200);
    const sessionCookie = signIn.cookies
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join('; ');
    const agent = await credentials.issueAgent({
      installationId: 'installation-main',
      actorName: 'release-agent',
      createdByActorId: owner.actorId,
      grants: [{ workspaceId: 'workspace-main', action: 'file.publish' }],
    });

    const dashboardSession = await app.inject({
      method: 'GET',
      url: '/api/v1/dashboard/session',
      headers: { cookie: sessionCookie },
    });
    expect(dashboardSession.statusCode).toBe(200);
    expect(dashboardSession.json()).toMatchObject({
      actorId: owner.actorId,
      canManageSettings: true,
      workspaces: [
        {
          workspaceId: 'workspace-main',
          actions: ['file.publish', 'live.edit', 'live.push', 'revision.read'],
        },
      ],
    });

    expect(dashboardSession.headers['set-cookie']).toBeUndefined();
    const admin = new Pool({ connectionString });
    await admin.query(`update auth.session set "expiresAt" = now() + interval '5 days'`);
    await admin.end();
    const refreshed = await app.inject({
      method: 'GET',
      url: '/api/v1/dashboard/session',
      headers: { cookie: sessionCookie },
    });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.cookies).toEqual([
      expect.objectContaining({
        name: signIn.cookies[0]?.name,
        value: signIn.cookies[0]?.value,
        maxAge: 7 * 24 * 60 * 60,
        httpOnly: true,
      }),
    ]);

    const settingsUrl = '/api/v1/dashboard/settings/html-preview';
    const savedSettings = await app.inject({
      method: 'PUT',
      url: settingsUrl,
      headers: { cookie: sessionCookie, origin: 'http://127.0.0.1:3000' },
      payload: { trustedResourceOrigins: ['https://cdn.example'] },
    });
    expect(savedSettings.statusCode).toBe(200);
    expect(
      await new PostgresHtmlPreviewSettingsRepository(database).findTrustedResourceOrigins(
        'installation-main',
      ),
    ).toEqual(['https://cdn.example']);
    expect(
      (await app.inject({ url: settingsUrl, headers: { cookie: sessionCookie } })).json()
        .trustedResourceOrigins,
    ).toEqual(['https://cdn.example']);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: settingsUrl,
          headers: { authorization: `Bearer ${agent.token}`, origin: 'http://127.0.0.1:3000' },
          payload: { trustedResourceOrigins: [] },
        })
      ).statusCode,
    ).toBe(403);

    const dashboardIssue = await app.inject({
      method: 'POST',
      url: '/api/v1/access-credentials',
      headers: { cookie: sessionCookie },
      payload: {
        actorName: 'dashboard-agent',
        grants: [{ workspaceId: 'workspace-main', action: 'revision.read' }],
      },
    });
    expect(dashboardIssue.statusCode).toBe(201);
    expect(dashboardIssue.json()).toMatchObject({
      actorName: 'dashboard-agent',
      token: expect.stringMatching(/^shf_v1\./),
    });
    const dashboardCredentialId = dashboardIssue.json().credentialId as string;
    const dashboardList = await app.inject({
      method: 'GET',
      url: '/api/v1/access-credentials',
      headers: { cookie: sessionCookie },
    });
    expect(dashboardList.statusCode).toBe(200);
    expect(dashboardList.json().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          credentialId: dashboardCredentialId,
          actorName: 'dashboard-agent',
        }),
      ]),
    );
    expect(JSON.stringify(dashboardList.json())).not.toContain(dashboardIssue.json().token);
    const bearerCannotAdminister = await app.inject({
      method: 'GET',
      url: '/api/v1/access-credentials',
      headers: { authorization: `Bearer ${agent.token}` },
    });
    expect(bearerCannotAdminister.statusCode).toBe(403);
    const dashboardRevoke = await app.inject({
      method: 'DELETE',
      url: `/api/v1/access-credentials/${dashboardCredentialId}`,
      headers: { cookie: sessionCookie },
    });
    expect(dashboardRevoke.statusCode).toBe(200);
    expect(dashboardRevoke.json()).toMatchObject({
      credentialId: dashboardCredentialId,
      revoked: true,
    });

    const body = multipart();
    const published = await app.inject({
      method: 'POST',
      url: '/api/v1/workspaces/workspace-main/artifacts',
      headers: {
        ...body.headers,
        authorization: `Bearer ${agent.token}`,
        'idempotency-key': 'auth-publish',
      },
      payload: body.payload,
    });
    expect(published.statusCode).toBe(201);
    expect(published.json().provenance.observed.actorId).toBe(agent.actorId);

    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/v1/workspaces/workspace-other/artifacts',
      headers: {
        ...body.headers,
        authorization: `Bearer ${agent.token}`,
        'idempotency-key': 'cross-workspace-publish',
      },
      payload: body.payload,
    });
    expect(forbidden.statusCode).toBe(403);

    const downloaded = await app.inject({
      method: 'GET',
      url: `/api/v1/revisions/${published.json().revisionId}/content`,
      headers: { cookie: sessionCookie },
    });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.body).toBe('authenticated shelf');

    const reader = await credentials.rotate({
      credentialId: agent.credentialId,
      rotatedByActorId: owner.actorId,
    });
    const changed = await app.inject({
      method: 'PATCH',
      url: `/api/v1/access-credentials/${reader.credentialId}`,
      headers: { cookie: sessionCookie },
      payload: {
        expectedGrants: [{ workspaceId: 'workspace-main', action: 'file.publish' }],
        grants: [{ workspaceId: 'workspace-main', action: 'revision.read' }],
      },
    });
    expect(changed.statusCode, changed.body).toBe(200);

    // Live socket work runs outside the HTTP request scope. Rotated tokens share an actor.
    const source = `/api/v1/revisions/${published.json().revisionId}/content`;
    const resolveImage = (credentialId: string) =>
      resolveShelfExportImage(
        { authorizer, revisionRepository, contentReader: content },
        { getSettings: async () => undefined, readLiveAsset: async () => undefined },
        'http://127.0.0.1:3000',
        { installationId: 'installation-main', actorId: agent.actorId, credentialId },
        new AbortController().signal,
      )(source);
    await expect(resolveImage(reader.credentialId)).resolves.toMatchObject({
      byteCount: Buffer.byteLength(downloaded.body),
    });
    await expect(resolveImage(agent.credentialId)).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });

    await humanAuth.revokeCurrentSession(new Headers({ cookie: sessionCookie }));
    const revoked = await app.inject({
      method: 'GET',
      url: `/api/v1/revisions/${published.json().revisionId}/content`,
      headers: { cookie: sessionCookie },
    });
    expect(revoked.statusCode).toBe(401);

    await credentials.revoke({
      credentialId: agent.credentialId,
      revokedByActorId: owner.actorId,
    });
    const revokedAgent = await app.inject({
      method: 'POST',
      url: '/api/v1/workspaces/workspace-main/artifacts',
      headers: {
        ...body.headers,
        authorization: `Bearer ${agent.token}`,
        'idempotency-key': 'revoked-agent-publish',
      },
      payload: body.payload,
    });
    expect(revokedAgent.statusCode).toBe(401);
  });
});

describePostgres('sign-in client address', () => {
  const baseUrl = 'http://127.0.0.1:3000';
  const credentials = { email: 'address@example.test', password: 'correct horse battery staple' };

  beforeAll(async () => {
    const database = createPostgresDatabase({ connectionString });
    await migratePostgresToLatest(database);
    await database.destroy();
  });

  it.each([
    {
      name: 'keeps the forwarded address without configured proxy trust',
      trustProxy: false,
      remoteAddress: '203.0.113.9',
      forwardedFor: '198.51.100.7',
      expected: '198.51.100.7',
    },
    {
      name: 'uses the address the trusted proxy appended',
      trustProxy: ['10.0.0.0/8'],
      remoteAddress: '10.0.0.2',
      forwardedFor: '192.0.2.1, 198.51.100.7',
      expected: '198.51.100.7',
    },
    {
      name: 'ignores a forwarded address from an untrusted peer',
      trustProxy: ['10.0.0.0/8'],
      remoteAddress: '203.0.113.9',
      forwardedFor: '192.0.2.1',
      expected: '203.0.113.9',
    },
    {
      name: 'groups IPv6 clients by network in framed mode',
      trustProxy: ['10.0.0.0/8'],
      framed: true,
      remoteAddress: '10.0.0.2',
      forwardedFor: '2001:db8:1:2::7',
      expected: '2001:0db8:0001:0002:0000:0000:0000:0000',
    },
  ])('$name', async ({ trustProxy, framed = false, remoteAddress, forwardedFor, expected }) => {
    const humanAuth = createHumanAuth({
      connectionString,
      baseUrl,
      secret: 'test-only-secret-with-more-than-thirty-two-characters',
      framed,
    });
    const app = Fastify({ trustProxy });
    const pool = new Pool({ connectionString });
    onTestFinished(async () => {
      await app.close();
      await humanAuth.close();
      await pool.end();
    });
    await registerHumanAuthRoutes(app, humanAuth);
    await humanAuth.bootstrapOwner({ ...credentials, name: 'Address Owner' });
    await pool.query('delete from auth.session');

    const signIn = await app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      remoteAddress,
      headers: {
        origin: baseUrl,
        'x-forwarded-for': forwardedFor,
        [CLIENT_ADDRESS_HEADER]: '192.0.2.66',
      },
      payload: credentials,
    });

    expect(signIn.statusCode).toBe(200);
    const sessions = await pool.query('select "ipAddress" from auth.session');
    expect(sessions.rows).toEqual([{ ipAddress: expected }]);
  });
});

async function close(
  app: FastifyInstance,
  closeHumanAuth: () => Promise<void>,
  closeDatabase: () => Promise<void>,
): Promise<void> {
  await app.close();
  await closeHumanAuth();
  await closeDatabase();
}
