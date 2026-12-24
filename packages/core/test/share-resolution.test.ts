import { describe, expect, it, vi } from 'vitest';

import {
  type ArtifactCatalogRepository,
  createProtectedSessionEstablishmentService,
  createShareResolutionService,
  type ShareRepository,
  type StoredShare,
} from '../src/index.js';

const ids = {
  artifact: 'art_AAAAAAAAAAAAAAAAAAAAAA',
  firstRevision: 'rev_BBBBBBBBBBBBBBBBBBBBBB',
  secondRevision: 'rev_CCCCCCCCCCCCCCCCCCCCCC',
  thirdRevision: 'rev_FFFFFFFFFFFFFFFFFFFFFF',
  latestShare: 'shr_DDDDDDDDDDDDDDDDDDDDDD',
  pinnedShare: 'shr_EEEEEEEEEEEEEEEEEEEEEE',
};
const validSecret = 'v'.repeat(43);
const wrongSecret = 'w'.repeat(43);

function fileRevision(revisionId: string, revisionNumber: number) {
  return {
    kind: 'file' as const,
    revisionId,
    revisionNumber,
    originalFileName: 'launch.md',
    mediaType: 'text/markdown',
    contentHash: `sha256:${revisionNumber.toString(16).padStart(64, '0')}`,
    byteCount: 84 + revisionNumber,
    createdAt: `2026-08-17T12:0${revisionNumber}:00.000Z`,
    provenance: {
      classification: 'direct-publish' as const,
      observed: { actorId: 'actor-private', operation: 'file.publish' as const },
    },
    publisherMetadata: { privateSource: 'agent-run' },
  };
}

function share(shareId: string, overrides: Partial<StoredShare> = {}): StoredShare {
  return {
    apiVersion: 'v1',
    installationId: 'installation-main',
    workspaceId: 'workspace-main',
    shareId,
    artifactId: ids.artifact,
    visibility: 'unlisted',
    accessType: 'protected',
    publicCode: null,
    target: { mode: 'latest' },
    createdByActorId: 'actor-private',
    createdAt: '2026-08-17T12:00:00.000Z',
    expiresAt: null,
    maxSessions: null,
    sessionsUsed: 0,
    revokedAt: null,
    revokedByActorId: null,
    ...overrides,
  };
}

function repository(overrides: Partial<ShareRepository>): ShareRepository {
  return {
    async findArtifactForShare() {
      return undefined;
    },
    async findRevisionForShare() {
      return undefined;
    },
    async findManagedRevisionNumbers() {
      return [];
    },
    async findCreateIdempotency() {
      return undefined;
    },
    async commitCreate(input) {
      return { status: 'committed', result: input.result };
    },
    async listShares() {
      return { items: [] };
    },
    async findShare() {
      return undefined;
    },
    async revokeShare() {
      return { status: 'not-found' };
    },
    async resolveShareTarget() {
      return undefined;
    },
    async resolvePublicShareTarget() {
      return undefined;
    },
    async establishProtectedSession() {
      return { status: 'unavailable' };
    },
    ...overrides,
  };
}

const capabilityCodec = {
  deriveSecret() {
    return 's'.repeat(43);
  },
  validateSecret(_shareId: string, secret: string) {
    return secret === validSecret;
  },
};

describe('anonymous share resolution', () => {
  it('allows only post-share history and returns adjacent revision navigation', async () => {
    const first = fileRevision(ids.firstRevision, 1);
    const second = fileRevision(ids.secondRevision, 2);
    const third = fileRevision(ids.thirdRevision, 3);
    const historyShare = share(ids.latestShare, {
      revisionAccess: 'shared-history',
      historyFromRevisionNumber: 2,
    });
    const resolved = {
      share: historyShare,
      artifact: {
        installationId: historyShare.installationId,
        workspaceId: historyShare.workspaceId,
        artifactId: historyShare.artifactId,
        kind: 'file' as const,
        name: 'Launch notes',
        createdAt: '2026-08-17T11:00:00.000Z',
        updatedAt: third.createdAt,
        latestRevision: third,
      },
      revision: {
        installationId: historyShare.installationId,
        workspaceId: historyShare.workspaceId,
        artifactId: historyShare.artifactId,
        revision: third,
      },
    };
    const revisions: ArtifactCatalogRepository = {
      async findArtifact() {
        return resolved.artifact;
      },
      async listArtifacts() {
        return { items: [resolved.artifact] };
      },
      async listArtifactRevisions(request) {
        const ordered =
          request.order === 'newest' ? [third, second, first] : [first, second, third];
        const candidates = ordered.filter((revision) =>
          request.cursorRevisionNumber === undefined
            ? true
            : request.order === 'newest'
              ? revision.revisionNumber < request.cursorRevisionNumber
              : revision.revisionNumber > request.cursorRevisionNumber,
        );
        return { items: candidates.slice(0, request.limit) };
      },
    };
    const resolve = createShareResolutionService({
      shares: repository({
        async resolveShareTarget() {
          return resolved;
        },
        async findRevisionForShare(revisionId) {
          const revision = [first, second, third].find((item) => item.revisionId === revisionId);
          return revision === undefined
            ? undefined
            : {
                installationId: historyShare.installationId,
                workspaceId: historyShare.workspaceId,
                artifactId: historyShare.artifactId,
                revision,
              };
        },
      }),
      revisions,
    });
    const authority = {
      type: 'protected-session' as const,
      shareId: ids.latestShare,
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    };

    await expect(resolve({ authority, revisionId: ids.secondRevision })).resolves.toMatchObject({
      revisionAccess: 'shared-history',
      revision: { revisionId: ids.secondRevision, revisionNumber: 2 },
      latestRevision: { revisionId: ids.thirdRevision, revisionNumber: 3 },
      navigation: {
        revisions: [
          { revisionId: ids.secondRevision, revisionNumber: 2 },
          { revisionId: ids.thirdRevision, revisionNumber: 3 },
        ],
        previous: null,
        next: { revisionId: ids.thirdRevision, revisionNumber: 3 },
      },
    });
    await expect(resolve({ authority, revisionId: ids.firstRevision })).rejects.toMatchObject({
      code: 'SHARE_NOT_FOUND',
    });
  });

  it('keeps target-only and pinned shares scoped to their resolved revision', async () => {
    const first = fileRevision(ids.firstRevision, 1);
    const second = fileRevision(ids.secondRevision, 2);
    const record = (stored: StoredShare, revision: typeof first) => ({
      share: stored,
      artifact: {
        installationId: stored.installationId,
        workspaceId: stored.workspaceId,
        artifactId: stored.artifactId,
        kind: 'file' as const,
        name: 'Launch notes',
        createdAt: '2026-08-17T11:00:00.000Z',
        updatedAt: second.createdAt,
        latestRevision: second,
      },
      revision: {
        installationId: stored.installationId,
        workspaceId: stored.workspaceId,
        artifactId: stored.artifactId,
        revision,
      },
    });
    const targetOnly = share(ids.latestShare);
    const pinned = share(ids.pinnedShare, {
      target: { mode: 'pinned', revisionId: ids.firstRevision },
    });
    const resolve = createShareResolutionService({
      shares: repository({
        async resolveShareTarget(shareId) {
          return shareId === ids.pinnedShare ? record(pinned, first) : record(targetOnly, second);
        },
        async findRevisionForShare() {
          return {
            installationId: targetOnly.installationId,
            workspaceId: targetOnly.workspaceId,
            artifactId: targetOnly.artifactId,
            revision: first,
          };
        },
      }),
    });
    const authority = (shareId: string) => ({
      type: 'protected-session' as const,
      shareId,
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });

    await expect(
      resolve({ authority: authority(ids.latestShare), revisionId: ids.firstRevision }),
    ).rejects.toMatchObject({ code: 'SHARE_NOT_FOUND' });
    await expect(
      resolve({ authority: authority(ids.pinnedShare), revisionId: ids.secondRevision }),
    ).rejects.toMatchObject({ code: 'SHARE_NOT_FOUND' });

    // A renderer session issued for the previous Latest revision keeps reading it.
    await expect(
      resolve({
        authority: authority(ids.latestShare),
        revisionId: ids.firstRevision,
        issuedRevision: true,
      }),
    ).resolves.toMatchObject({ revision: { revisionId: ids.firstRevision } });
    await expect(
      resolve({
        authority: authority(ids.pinnedShare),
        revisionId: ids.secondRevision,
        issuedRevision: true,
      }),
    ).rejects.toMatchObject({ code: 'SHARE_NOT_FOUND' });
  });

  it('advances a latest target on every request while keeping a pinned target exact', async () => {
    const first = fileRevision(ids.firstRevision, 1);
    let current = first;
    const latest = share(ids.latestShare);
    const pinned = share(ids.pinnedShare, {
      target: { mode: 'pinned', revisionId: ids.firstRevision },
    });
    const resolve = createShareResolutionService({
      shares: repository({
        async resolveShareTarget(shareId) {
          const stored = shareId === ids.latestShare ? latest : pinned;
          const revision = stored.target.mode === 'latest' ? current : first;
          return {
            share: stored,
            artifact: {
              installationId: 'installation-main',
              workspaceId: 'workspace-main',
              artifactId: ids.artifact,
              kind: 'file',
              name: 'Launch notes',
              createdAt: '2026-08-17T11:00:00.000Z',
              updatedAt: current.createdAt,
              latestRevision: current,
            },
            revision: {
              installationId: 'installation-main',
              workspaceId: 'workspace-main',
              artifactId: ids.artifact,
              revision,
            },
          };
        },
      }),
      clock: () => new Date('2026-08-17T12:30:00.000Z'),
    });

    const authority = (shareId: string) => ({
      type: 'protected-session' as const,
      shareId,
      sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
    await expect(resolve({ authority: authority(ids.latestShare) })).resolves.toMatchObject({
      revision: { revisionId: ids.firstRevision },
    });
    current = fileRevision(ids.secondRevision, 2);
    await expect(resolve({ authority: authority(ids.latestShare) })).resolves.toMatchObject({
      revision: { revisionId: ids.secondRevision },
    });
    await expect(resolve({ authority: authority(ids.pinnedShare) })).resolves.toMatchObject({
      revision: { revisionId: ids.firstRevision },
    });
  });

  it('collapses invalid, missing, revoked, and exactly expired capabilities to one miss', async () => {
    const expired = share(ids.latestShare, { expiresAt: '2026-08-17T12:30:00.000Z' });
    const find = vi.fn(async () => undefined);
    const resolveMissing = createShareResolutionService({
      shares: repository({ resolvePublicShareTarget: find }),
      clock: () => new Date('2026-08-17T12:30:00.000Z'),
    });
    const revision = fileRevision(ids.firstRevision, 1);
    const record = (stored: StoredShare) => ({
      share: stored,
      artifact: {
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        artifactId: ids.artifact,
        kind: 'file' as const,
        name: 'Launch notes',
        createdAt: '2026-08-17T11:00:00.000Z',
        updatedAt: revision.createdAt,
        latestRevision: revision,
      },
      revision: {
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        artifactId: ids.artifact,
        revision,
      },
    });
    const resolveExpired = createShareResolutionService({
      shares: repository({
        async resolveShareTarget() {
          return record(expired);
        },
      }),
      clock: () => new Date('2026-08-17T12:30:00.000Z'),
    });
    const resolveRevoked = createShareResolutionService({
      shares: repository({
        async resolveShareTarget() {
          return record(share(ids.latestShare, { revokedAt: '2026-08-17T12:15:00.000Z' }));
        },
      }),
    });

    for (const promise of [
      resolveMissing({ authority: { type: 'public', publicCode: 'MissingCode1' } }),
      resolveExpired({
        authority: {
          type: 'protected-session',
          shareId: ids.latestShare,
          sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        },
      }),
      resolveRevoked({
        authority: {
          type: 'protected-session',
          shareId: ids.latestShare,
          sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        },
      }),
      resolveMissing({ authority: { type: 'public', publicCode: 'bad' } }),
    ]) {
      await expect(promise).rejects.toMatchObject({ code: 'SHARE_NOT_FOUND' });
    }
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('returns a sanitized file projection with only a public content action', async () => {
    const baseRevision = fileRevision(ids.secondRevision, 2);
    const revision = {
      ...baseRevision,
      publisherMetadata: {
        title: '  Release notes  ',
        description: 'A concise overview.',
        category: 'release',
      },
    };
    const resolve = createShareResolutionService({
      shares: repository({
        async resolveShareTarget() {
          return {
            share: share(ids.latestShare),
            artifact: {
              installationId: 'installation-main',
              workspaceId: 'workspace-main',
              artifactId: ids.artifact,
              kind: 'file',
              name: 'Launch notes',
              createdAt: '2026-08-17T11:00:00.000Z',
              updatedAt: revision.createdAt,
              latestRevision: revision,
            },
            revision: {
              installationId: 'installation-main',
              workspaceId: 'workspace-main',
              artifactId: ids.artifact,
              revision,
            },
          };
        },
      }),
    });

    const result = await resolve({
      authority: {
        type: 'protected-session',
        shareId: ids.latestShare,
        sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      },
    });

    expect(result).toEqual({
      apiVersion: 'v1',
      shareId: ids.latestShare,
      accessType: 'protected',
      commentPolicy: 'off',
      revisionAccess: 'target-only',
      target: { mode: 'latest' },
      artifact: { artifactId: ids.artifact, kind: 'file', name: 'Launch notes' },
      revision: {
        title: 'Release notes',
        publisherMetadata: {
          title: '  Release notes  ',
          description: 'A concise overview.',
          category: 'release',
        },
        kind: 'file',
        revisionId: ids.secondRevision,
        revisionNumber: 2,
        createdAt: revision.createdAt,
        originalFileName: 'launch.md',
        mediaType: 'text/markdown',
        byteCount: revision.byteCount,
      },
      latestRevision: {
        revisionId: ids.secondRevision,
        revisionNumber: 2,
        createdAt: revision.createdAt,
      },
      action: {
        type: 'content',
        path: `/api/v1/public/shares/${ids.latestShare}/content`,
      },
      expiresAt: null,
    });
    expect(JSON.stringify(result)).not.toMatch(
      /workspace|installation|actor|provenance|contentHash|contentId|credential|storage/i,
    );
  });

  it('returns a sanitized folder projection with a public tree action', async () => {
    const revision = {
      kind: 'folder' as const,
      revisionId: ids.firstRevision,
      revisionNumber: 1,
      rootName: 'prototype',
      contentHash: `sha256:${'a'.repeat(64)}`,
      byteCount: 2048,
      fileCount: 7,
      createdAt: '2026-08-17T12:01:00.000Z',
      provenance: {
        classification: 'direct-publish' as const,
        observed: { actorId: 'actor-private', operation: 'file.publish' as const },
      },
      publisherMetadata: {
        title: '  Prototype preview  ',
        description: 'A published folder.',
        category: 'prototype',
      },
    };
    const stored = share(ids.pinnedShare, {
      target: { mode: 'pinned', revisionId: ids.firstRevision },
    });
    const resolve = createShareResolutionService({
      shares: repository({
        async resolveShareTarget() {
          return {
            share: stored,
            artifact: {
              installationId: 'installation-main',
              workspaceId: 'workspace-main',
              artifactId: ids.artifact,
              kind: 'folder',
              name: 'Prototype',
              createdAt: '2026-08-17T11:00:00.000Z',
              updatedAt: revision.createdAt,
              latestRevision: revision,
            },
            revision: {
              installationId: 'installation-main',
              workspaceId: 'workspace-main',
              artifactId: ids.artifact,
              revision,
            },
          };
        },
      }),
    });

    const result = await resolve({
      authority: {
        type: 'protected-session',
        shareId: ids.pinnedShare,
        sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      },
    });

    expect(result).toEqual({
      apiVersion: 'v1',
      shareId: ids.pinnedShare,
      accessType: 'protected',
      commentPolicy: 'off',
      revisionAccess: 'target-only',
      target: { mode: 'pinned', revisionId: ids.firstRevision },
      artifact: { artifactId: ids.artifact, kind: 'folder', name: 'Prototype' },
      revision: {
        title: 'Prototype preview',
        publisherMetadata: {
          title: '  Prototype preview  ',
          description: 'A published folder.',
          category: 'prototype',
        },
        kind: 'folder',
        revisionId: ids.firstRevision,
        revisionNumber: 1,
        createdAt: revision.createdAt,
        rootName: 'prototype',
        byteCount: 2048,
        fileCount: 7,
      },
      latestRevision: {
        revisionId: ids.firstRevision,
        revisionNumber: 1,
        createdAt: revision.createdAt,
      },
      action: {
        type: 'tree',
        path: `/api/v1/public/shares/${ids.pinnedShare}/tree`,
      },
      expiresAt: null,
    });
    expect(JSON.stringify(result)).not.toMatch(
      /workspace|installation|actor|provenance|contentHash|contentId|credential|storage/i,
    );
  });

  it('resolves a secretless Public selector and uses selector action paths', async () => {
    const revision = fileRevision(ids.firstRevision, 1);
    const stored = share(ids.latestShare, {
      accessType: 'public',
      publicCode: 'PublicCode12',
      expiresAt: null,
    });
    const resolve = createShareResolutionService({
      shares: repository({
        async resolvePublicShareTarget() {
          return {
            share: stored,
            artifact: {
              installationId: stored.installationId,
              workspaceId: stored.workspaceId,
              artifactId: stored.artifactId,
              kind: 'file',
              name: 'Launch notes',
              createdAt: stored.createdAt,
              updatedAt: revision.createdAt,
              latestRevision: revision,
            },
            revision: {
              installationId: stored.installationId,
              workspaceId: stored.workspaceId,
              artifactId: stored.artifactId,
              revision,
            },
          };
        },
      }),
      clock: () => new Date('2026-08-18T12:00:00.000Z'),
    });

    const result = await resolve({ authority: { type: 'public', publicCode: 'PublicCode12' } });
    expect(result).toMatchObject({
      revision: { publisherMetadata: { privateSource: 'agent-run' } },
      accessType: 'public',
      publicCode: 'PublicCode12',
      expiresAt: null,
      action: { path: '/api/v1/public/links/PublicCode12/content' },
    });
    expect(JSON.stringify(result)).not.toMatch(
      /workspace|installation|actor|provenance|contentHash|contentId|credential|storage/i,
    );
  });

  it('projects folder publisher metadata through a Public selector', async () => {
    const revision = {
      kind: 'folder' as const,
      revisionId: ids.firstRevision,
      revisionNumber: 1,
      rootName: 'prototype',
      contentHash: `sha256:${'a'.repeat(64)}`,
      byteCount: 2048,
      fileCount: 7,
      createdAt: '2026-08-17T12:01:00.000Z',
      provenance: {
        classification: 'direct-publish' as const,
        observed: { actorId: 'actor-private', operation: 'file.publish' as const },
      },
      publisherMetadata: { description: 'A public folder.', category: 'prototype' },
    };
    const stored = share(ids.latestShare, { accessType: 'public', publicCode: 'PublicCode12' });
    const resolve = createShareResolutionService({
      shares: repository({
        async resolvePublicShareTarget() {
          return {
            share: stored,
            artifact: {
              installationId: stored.installationId,
              workspaceId: stored.workspaceId,
              artifactId: stored.artifactId,
              kind: 'folder',
              name: 'Prototype',
              createdAt: stored.createdAt,
              updatedAt: revision.createdAt,
              latestRevision: revision,
            },
            revision: {
              installationId: stored.installationId,
              workspaceId: stored.workspaceId,
              artifactId: stored.artifactId,
              revision,
            },
          };
        },
      }),
    });

    const result = await resolve({ authority: { type: 'public', publicCode: 'PublicCode12' } });
    expect(result).toMatchObject({
      accessType: 'public',
      publicCode: 'PublicCode12',
      revision: {
        kind: 'folder',
        publisherMetadata: { description: 'A public folder.', category: 'prototype' },
      },
      action: { path: '/api/v1/public/links/PublicCode12/tree' },
    });
    expect(JSON.stringify(result)).not.toMatch(
      /workspace|installation|actor|provenance|contentHash|contentId|credential|storage/i,
    );
  });

  it('allows the final established session after the limit while blocking a new establishment', async () => {
    const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const stored = share(ids.latestShare, { maxSessions: 1, sessionsUsed: 1 });
    const repositoryWithLimit = repository({
      async establishProtectedSession(request) {
        if (request.sessionId !== sessionId) return { status: 'unavailable' };
        return {
          status: 'reused',
          result: {
            share: stored,
            sessionId,
            establishedAt: '2026-08-18T12:00:00.000Z',
            receiptExpiresAt: '2026-08-19T12:00:00.000Z',
          },
        };
      },
      async resolveShareTarget() {
        const revision = fileRevision(ids.firstRevision, 1);
        return {
          share: stored,
          artifact: {
            installationId: stored.installationId,
            workspaceId: stored.workspaceId,
            artifactId: stored.artifactId,
            kind: 'file',
            name: 'Launch notes',
            createdAt: stored.createdAt,
            updatedAt: revision.createdAt,
            latestRevision: revision,
          },
          revision: {
            installationId: stored.installationId,
            workspaceId: stored.workspaceId,
            artifactId: stored.artifactId,
            revision,
          },
        };
      },
    });
    const establish = createProtectedSessionEstablishmentService({
      shares: repositoryWithLimit,
      capabilityCodec,
      clock: () => new Date('2026-08-18T12:30:00.000Z'),
    });
    const resolve = createShareResolutionService({
      shares: repositoryWithLimit,
      clock: () => new Date('2026-08-18T12:30:00.000Z'),
    });

    await expect(
      establish({ shareId: ids.latestShare, secret: validSecret, sessionId }),
    ).resolves.toMatchObject({ reused: true });
    await expect(
      establish({
        shareId: ids.latestShare,
        secret: validSecret,
        sessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      }),
    ).rejects.toMatchObject({ code: 'SHARE_NOT_FOUND' });
    await expect(
      resolve({ authority: { type: 'protected-session', shareId: ids.latestShare, sessionId } }),
    ).resolves.toMatchObject({ shareId: ids.latestShare });
  });

  it('normalizes wrong capability, wrong mode, missing, and limit-blocked establishment', async () => {
    const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const publicStored = share(ids.latestShare, {
      accessType: 'public',
      publicCode: 'PublicCode12',
      expiresAt: '2026-08-19T12:00:00.000Z',
    });
    const establish = createProtectedSessionEstablishmentService({
      shares: repository({
        async establishProtectedSession() {
          return { status: 'unavailable' };
        },
      }),
      capabilityCodec,
      clock: () => new Date('2026-08-18T12:00:00.000Z'),
    });
    const wrongMode = createShareResolutionService({
      shares: repository({
        async resolveShareTarget() {
          const revision = fileRevision(ids.firstRevision, 1);
          return {
            share: publicStored,
            artifact: {
              installationId: publicStored.installationId,
              workspaceId: publicStored.workspaceId,
              artifactId: publicStored.artifactId,
              kind: 'file',
              name: 'Launch notes',
              createdAt: publicStored.createdAt,
              updatedAt: revision.createdAt,
              latestRevision: revision,
            },
            revision: {
              installationId: publicStored.installationId,
              workspaceId: publicStored.workspaceId,
              artifactId: publicStored.artifactId,
              revision,
            },
          };
        },
      }),
    });

    for (const promise of [
      establish({ shareId: ids.latestShare, secret: wrongSecret, sessionId }),
      establish({ shareId: ids.latestShare, secret: validSecret, sessionId }),
      establish({ shareId: 'malformed', secret: validSecret, sessionId }),
      wrongMode({ authority: { type: 'protected-session', shareId: ids.latestShare, sessionId } }),
    ]) {
      await expect(promise).rejects.toMatchObject({ code: 'SHARE_NOT_FOUND' });
    }
  });
});
