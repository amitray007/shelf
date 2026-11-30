import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createShelfApp } from '../src/app.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await createShelfApp({
    documentLiveRoutes: true,
    stagingRoot: '/tmp/shelf-openapi-contract',
    authenticator: { async authenticate() {} },
    authorizer: { async authorize() {} },
    htmlPreviewSettings: {
      async isOwner() {
        return false;
      },
      async read() {
        throw new Error('OpenAPI fixture does not read settings.');
      },
      async save() {
        throw new Error('OpenAPI fixture does not save settings.');
      },
    },
    dashboardAccess: {
      async session() {
        return { actorId: 'actor-openapi', workspaces: [] };
      },
      async list() {
        return { items: [] };
      },
      async issue() {
        throw new Error('OpenAPI fixture does not issue credentials.');
      },
      async updateGrants() {
        throw new Error('OpenAPI fixture does not update credentials.');
      },
      async revoke() {
        throw new Error('OpenAPI fixture does not revoke credentials.');
      },
      async createWorkspace() {
        throw new Error('OpenAPI fixture does not create workspaces.');
      },
      async deleteWorkspace() {
        throw new Error('OpenAPI fixture does not delete workspaces.');
      },
    },
  });
});

afterAll(async () => {
  await app.close();
});

describe('OpenAPI v1', () => {
  it('contains the stable streamed publish operation and canonical responses', () => {
    const document = app.swagger();
    const serialized = JSON.stringify(document);

    expect(document.openapi).toBe('3.1.0');
    expect(document).toHaveProperty(
      ['paths', '/api/v1/workspaces/{workspaceId}/artifacts', 'post', 'operationId'],
      'publishFileV1',
    );
    expect(document).toHaveProperty(
      [
        'paths',
        '/api/v1/workspaces/{workspaceId}/artifacts/{artifactId}/revisions',
        'post',
        'operationId',
      ],
      'publishArtifactRevisionV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/workspaces/{workspaceId}/artifacts', 'get', 'operationId'],
      'listArtifactsV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/artifacts/{artifactId}', 'get', 'operationId'],
      'getArtifactV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/artifacts/{artifactId}/revisions', 'get', 'operationId'],
      'listArtifactRevisionsV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/artifacts/{artifactId}', 'patch', 'operationId'],
      'renameArtifactV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/trash/{artifactId}', 'delete', 'operationId'],
      'permanentlyDeleteArtifactV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/workspaces/{workspaceId}/trash', 'delete', 'operationId'],
      'emptyTrashV1',
    );
    expect(document).toHaveProperty(
      [
        'paths',
        '/api/v1/workspaces/{workspaceId}/artifacts/{artifactId}/restores',
        'post',
        'operationId',
      ],
      'restoreArtifactRevisionV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/workspaces/{workspaceId}/folders', 'post', 'operationId'],
      'publishFolderV1',
    );
    expect(document).toHaveProperty(
      [
        'paths',
        '/api/v1/workspaces/{workspaceId}/folders/{artifactId}/revisions',
        'post',
        'operationId',
      ],
      'publishFolderRevisionV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/revisions/{revisionId}/tree', 'get', 'operationId'],
      'getFolderTreeV1',
    );
    expect(document).toHaveProperty(
      [
        'paths',
        '/api/v1/revisions/{baseRevisionId}/comparisons/{targetRevisionId}',
        'get',
        'operationId',
      ],
      'compareRevisionsV1',
    );
    expect(serialized).toContain('multipart/form-data');
    expect(serialized).toContain('PublishResult');
    expect(serialized).toContain('ErrorEnvelope');
    expect(serialized).toContain('revision.restore');
    expect(document).toHaveProperty(
      ['paths', '/api/v1/revisions/{revisionId}/content', 'get', 'operationId'],
      'downloadRevisionContentV1',
    );
    expect(document).toHaveProperty([
      'paths',
      '/api/v1/revisions/{revisionId}/content',
      'get',
      'responses',
      '206',
    ]);
    expect(document).toHaveProperty([
      'paths',
      '/api/v1/revisions/{revisionId}/content',
      'get',
      'responses',
      '304',
    ]);
    expect(document).toHaveProperty([
      'paths',
      '/api/v1/revisions/{revisionId}/content',
      'get',
      'responses',
      '416',
    ]);
    expect(document).toHaveProperty([
      'paths',
      '/api/v1/revisions/{revisionId}/content',
      'get',
      'responses',
      '206',
      'headers',
      'Content-Range',
    ]);
    expect(document).toHaveProperty([
      'paths',
      '/api/v1/revisions/{revisionId}/content',
      'get',
      'responses',
      '200',
      'content',
      'application/octet-stream',
    ]);
    expect(serialized).toContain('if-none-match');
    expect(document).toHaveProperty(
      [
        'paths',
        '/api/v1/workspaces/{workspaceId}/artifacts/{artifactId}/shares',
        'post',
        'operationId',
      ],
      'createShareV1',
    );
    const createShareBody = JSON.stringify(
      document.paths?.['/api/v1/workspaces/{workspaceId}/artifacts/{artifactId}/shares']?.post
        ?.requestBody,
    );
    for (const field of ['accessType', 'target', 'expiresIn', 'expiresAt', 'maxSessions']) {
      expect(createShareBody).toContain(field);
    }
    expect(document).toHaveProperty(
      ['paths', '/api/v1/workspaces/{workspaceId}/shares', 'get', 'operationId'],
      'listSharesV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/workspaces/{workspaceId}/shares/{shareId}', 'delete', 'operationId'],
      'revokeShareV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/public/config', 'get', 'operationId'],
      'getPublicClientConfigV1',
    );
    for (const [path, operationId] of [
      ['/api/v1/public/shares/{shareId}/sessions', 'establishProtectedShareSessionV1'],
      ['/api/v1/public/shares/{shareId}/resolve', 'resolveProtectedShareV1'],
      ['/api/v1/public/shares/{shareId}/content', 'downloadProtectedShareContentV1'],
      ['/api/v1/public/shares/{shareId}/tree', 'getProtectedShareTreeV1'],
    ] as const) {
      expect(document).toHaveProperty(['paths', path, 'post', 'operationId'], operationId);
      const operation = document.paths?.[path]?.post;
      expect(operation?.security).toBeUndefined();
      expect(JSON.stringify(operation?.parameters ?? [])).not.toContain('secret');
      expect(operation?.requestBody).toBeDefined();
    }
    for (const [path, operationId] of [
      ['/api/v1/public/links/{publicCode}/resolve', 'resolvePublicLinkV1'],
      ['/api/v1/public/links/{publicCode}/content', 'downloadPublicLinkContentV1'],
      ['/api/v1/public/links/{publicCode}/tree', 'getPublicLinkTreeV1'],
    ] as const) {
      expect(document).toHaveProperty(['paths', path, 'get', 'operationId'], operationId);
      const operation = document.paths?.[path]?.get;
      expect(operation?.security).toBeUndefined();
      expect(operation?.requestBody).toBeUndefined();
      expect(JSON.stringify(operation?.parameters ?? [])).not.toContain('secret');
    }
    expect(
      JSON.stringify(
        document.paths?.['/api/v1/public/shares/{shareId}/content']?.post?.requestBody,
      ),
    ).toContain('token');
    for (const [path, method] of [
      ['/api/v1/public/shares/{shareId}/sessions', 'post'],
      ['/api/v1/public/shares/{shareId}/resolve', 'post'],
      ['/api/v1/public/shares/{shareId}/content', 'post'],
      ['/api/v1/public/shares/{shareId}/tree', 'post'],
      ['/api/v1/public/links/{publicCode}/resolve', 'get'],
      ['/api/v1/public/links/{publicCode}/content', 'get'],
      ['/api/v1/public/links/{publicCode}/tree', 'get'],
    ] as const) {
      const responses = document.paths?.[path]?.[method]?.responses ?? {};
      for (const response of Object.values(responses)) {
        const serializedResponse = JSON.stringify(response);
        for (const header of [
          'Cache-Control',
          'Referrer-Policy',
          'X-Content-Type-Options',
          'X-Robots-Tag',
        ]) {
          expect(serializedResponse).toContain(header);
        }
      }
    }
    expect(document).toHaveProperty(
      ['paths', '/api/v1/dashboard/session', 'get', 'operationId'],
      'getDashboardSessionV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/access-credentials', 'get', 'operationId'],
      'listDashboardCredentialsV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/access-credentials', 'post', 'operationId'],
      'issueDashboardCredentialV1',
    );
    const credentialPath = '/api/v1/access-credentials/{credentialId}';
    expect(document).toHaveProperty(
      ['paths', credentialPath, 'patch', 'operationId'],
      'updateDashboardCredentialGrantsV1',
    );
    expect(document.paths?.[credentialPath]?.patch?.security).toEqual([{ cookieAuth: [] }]);
    expect(document).toHaveProperty(
      ['paths', '/api/v1/access-credentials/{credentialId}', 'delete', 'operationId'],
      'revokeDashboardCredentialV1',
    );
    expect(document).toHaveProperty(
      ['paths', '/api/v1/workspaces', 'post', 'operationId'],
      'createWorkspaceV1',
    );
    expect(document.paths?.['/api/v1/workspaces']?.post?.security).toEqual([{ cookieAuth: [] }]);
    for (const [path, method] of [
      ['/api/v1/workspaces/{workspaceId}/artifacts', 'get'],
      ['/api/v1/artifacts/{artifactId}', 'get'],
      ['/api/v1/artifacts/{artifactId}', 'patch'],
      ['/api/v1/artifacts/{artifactId}/revisions', 'get'],
      ['/api/v1/workspaces/{workspaceId}/artifacts/{artifactId}/restores', 'post'],
      ['/api/v1/trash/{artifactId}', 'delete'],
      ['/api/v1/workspaces/{workspaceId}/trash', 'delete'],
      ['/api/v1/revisions/{revisionId}/content', 'get'],
      ['/api/v1/revisions/{revisionId}/tree', 'get'],
      ['/api/v1/revisions/{baseRevisionId}/comparisons/{targetRevisionId}', 'get'],
      ['/api/v1/workspaces/{workspaceId}/artifacts/{artifactId}/shares', 'post'],
      ['/api/v1/workspaces/{workspaceId}/shares', 'get'],
      ['/api/v1/workspaces/{workspaceId}/shares/{shareId}', 'delete'],
    ] as const) {
      expect(document.paths?.[path]?.[method]?.security).toEqual([
        { bearerAuth: [] },
        { cookieAuth: [] },
      ]);
    }
  });

  it('documents owner settings operations with human-session authentication', () => {
    const document = app.swagger();
    const path = '/api/v1/dashboard/settings/html-preview';
    for (const [method, operationId] of [
      ['get', 'getHtmlPreviewSettingsV1'],
      ['put', 'updateHtmlPreviewSettingsV1'],
    ] as const) {
      expect(document.paths?.[path]?.[method]).toMatchObject({
        operationId,
        security: [{ cookieAuth: [] }],
      });
    }
    expect(document.paths?.[path]?.put?.requestBody).toMatchObject({
      required: true,
      content: {
        'application/json': {
          schema: {
            additionalProperties: false,
            required: ['trustedResourceOrigins'],
            properties: {
              trustedResourceOrigins: {
                type: 'array',
                maxItems: 32,
                items: { type: 'string', minLength: 1, maxLength: 2048 },
              },
            },
          },
        },
      },
    });
  });

  it('matches the checked generated contract', async () => {
    const checked = await readFile(new URL('../openapi/v1.json', import.meta.url), 'utf8');
    expect(JSON.parse(checked)).toEqual(app.swagger());
  });

  it('documents the shared export operation and its sealed revision selector', () => {
    expect(app.swagger().paths?.['/api/v1/live/artifacts/{id}/export']?.get).toMatchObject({
      operationId: 'exportLiveArtifactV1',
      parameters: expect.arrayContaining([
        expect.objectContaining({ in: 'query', name: 'revisionId', required: false }),
      ]),
    });
  });
});
