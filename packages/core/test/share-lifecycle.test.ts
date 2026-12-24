import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import {
  ArtifactNotFoundError,
  createShareLifecycleService,
  type ShareRepository,
  type StoredShare,
  shareLifecycleStatus,
} from '../src/index.js';

const ids = {
  artifact: 'art_AAAAAAAAAAAAAAAAAAAAAA',
  firstRevision: 'rev_BBBBBBBBBBBBBBBBBBBBBB',
  secondRevision: 'rev_CCCCCCCCCCCCCCCCCCCCCC',
  share: 'shr_DDDDDDDDDDDDDDDDDDDDDD',
};

function artifact(overrides: Record<string, unknown> = {}) {
  return {
    installationId: 'installation-main',
    workspaceId: 'workspace-main',
    artifactId: ids.artifact,
    kind: 'file' as const,
    name: 'Launch notes',
    createdAt: '2026-08-17T11:00:00.000Z',
    updatedAt: '2026-08-17T11:30:00.000Z',
    latestRevision: {
      kind: 'file' as const,
      revisionId: ids.secondRevision,
      revisionNumber: 2,
      originalFileName: 'launch.md',
      mediaType: 'text/markdown',
      contentHash: `sha256:${'c'.repeat(64)}`,
      byteCount: 84,
      createdAt: '2026-08-17T11:30:00.000Z',
      provenance: {
        classification: 'direct-publish' as const,
        observed: { actorId: 'actor-publisher', operation: 'file.publish' as const },
      },
      publisherMetadata: { privateSource: 'agent-run' },
    },
    ...overrides,
  };
}

function repository(overrides: Partial<ShareRepository> = {}): ShareRepository {
  return {
    async findArtifactForShare() {
      return artifact();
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
    async findArtifactDefaultShares() {
      return { generations: { protected: 0, public: 0 } };
    },
    async findShare() {
      return undefined;
    },
    async revokeShare() {
      return { status: 'not-found' };
    },
    async setCommentPolicy() {
      return { status: 'not-found' as const };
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
  validateSecret() {
    return true;
  },
};

function storedShare(overrides: Partial<StoredShare> = {}): StoredShare {
  return {
    apiVersion: 'v1',
    installationId: 'installation-main',
    workspaceId: 'workspace-main',
    shareId: ids.share,
    artifactId: ids.artifact,
    visibility: 'unlisted',
    accessType: 'protected',
    commentPolicy: 'off',
    publicCode: null,
    target: { mode: 'latest' },
    createdByActorId: 'actor-publisher',
    createdAt: '2026-08-17T12:00:00.000Z',
    expiresAt: null,
    maxSessions: null,
    sessionsUsed: 0,
    revokedAt: null,
    revokedByActorId: null,
    ...overrides,
  };
}

describe('share lifecycle service', () => {
  it('replays an identical create with the same canonical capability URL and conflicts on change', async () => {
    let idempotency: { fingerprint: string; result: Record<string, unknown> } | undefined;
    const commitCreate = vi.fn(async (input) => {
      if (idempotency === undefined) {
        idempotency = { fingerprint: input.fingerprint, result: input.result };
        return { status: 'committed' as const, result: input.result };
      }
      if (idempotency.fingerprint !== input.fingerprint) return { status: 'conflict' as const };
      return { status: 'replayed' as const, result: idempotency.result };
    });
    const authorization: unknown[] = [];
    const service = createShareLifecycleService({
      authorizer: {
        async authorize(request) {
          authorization.push(request);
        },
      },
      shares: {
        async findArtifactForShare() {
          return artifact();
        },
        async findRevisionForShare() {
          return undefined;
        },
        async findCreateIdempotency() {
          return idempotency;
        },
        commitCreate,
        async listShares() {
          return { items: [] };
        },
        async findShare() {
          return undefined;
        },
        async revokeShare() {
          return { status: 'not-found' as const };
        },
        async resolveShareTarget() {
          return undefined;
        },
      },
      capabilityCodec: {
        deriveSecret() {
          return 's'.repeat(43);
        },
        validateSecret() {
          return true;
        },
      },
      clock: () => new Date('2026-08-17T12:00:00.000Z'),
      generateShareId: () => ids.share,
    });
    const request = {
      installationId: 'installation-main',
      workspaceId: 'workspace-main',
      actorId: 'actor-publisher',
      artifactId: ids.artifact,
      target: { mode: 'latest' as const },
      expiresAt: '2026-08-24T12:00:00.000Z',
      idempotencyKey: 'share-launch-notes',
      requestId: 'request-create-share',
    };

    const created = await service.createShare(request);
    const replayed = await service.createShare({ ...request, requestId: 'request-retry' });

    expect(created).toMatchObject({
      shareId: ids.share,
      replayed: false,
      url: `/s/${ids.share}#${'s'.repeat(43)}`,
    });
    expect(replayed).toMatchObject({
      shareId: ids.share,
      requestId: 'request-retry',
      replayed: true,
      url: created.url,
    });
    expect(authorization.map((value) => (value as { action: string }).action)).toEqual([
      'file.publish',
      'revision.read',
      'file.publish',
      'revision.read',
    ]);
    expect(commitCreate).toHaveBeenCalledTimes(1);

    await expect(
      service.createShare({
        ...request,
        expiresAt: '2026-08-25T12:00:00.000Z',
        requestId: 'request-conflict',
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(commitCreate).toHaveBeenCalledTimes(1);
  });

  it('replays a pre-comment-policy fingerprint and upgrades it before future retries', async () => {
    let idempotency: { fingerprint: string; result: Record<string, unknown> } | undefined;
    const rewrite = vi.fn(async (input: { fingerprint: string }) => {
      if (idempotency !== undefined) idempotency.fingerprint = input.fingerprint;
    });
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares: {
        async findArtifactForShare() {
          return artifact();
        },
        async findRevisionForShare() {
          return undefined;
        },
        async findCreateIdempotency() {
          return idempotency;
        },
        async commitCreate(input) {
          idempotency = { fingerprint: input.fingerprint, result: input.result };
          return { status: 'committed' as const, result: input.result };
        },
        rewriteCreateIdempotencyFingerprint: rewrite,
      } as ShareRepository,
      capabilityCodec,
      clock: () => new Date('2026-08-17T12:00:00.000Z'),
      generateShareId: () => ids.share,
    });
    const request = {
      installationId: 'installation-main',
      workspaceId: 'workspace-main',
      actorId: 'actor-publisher',
      artifactId: ids.artifact,
      target: { mode: 'latest' as const },
      expiresAt: '2026-08-24T12:00:00.000Z',
      idempotencyKey: 'legacy-share-key',
      requestId: 'legacy-first',
    };
    await service.createShare(request);
    expect(idempotency).toBeDefined();
    const legacyRecord = idempotency;
    if (legacyRecord === undefined) throw new Error('expected idempotency record');
    legacyRecord.fingerprint = `share-create-request/v1:sha256:${createHash('sha256')
      .update(
        JSON.stringify({
          version: 1,
          artifactId: ids.artifact,
          target: { mode: 'latest' },
          expiresAt: request.expiresAt,
        }),
      )
      .digest('hex')}`;

    await expect(
      service.createShare({ ...request, requestId: 'legacy-retry' }),
    ).resolves.toMatchObject({
      replayed: true,
    });
    expect(rewrite).toHaveBeenCalledOnce();
    const upgraded = idempotency?.fingerprint;
    await expect(
      service.createShare({ ...request, requestId: 'upgraded-retry' }),
    ).resolves.toMatchObject({
      replayed: true,
    });
    expect(idempotency?.fingerprint).toBe(upgraded);
  });

  it('creates a pinned share only when the revision belongs to the artifact scope', async () => {
    const commitCreate = vi.fn(async (input) => ({
      status: 'committed' as const,
      result: input.result,
    }));
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares: repository({
        async findManagedRevisionNumbers() {
          return [{ artifactId: ids.artifact, revisionId: ids.secondRevision, revisionNumber: 2 }];
        },
        commitCreate,
      }),
      capabilityCodec,
      clock: () => new Date('2026-08-17T12:00:00.000Z'),
      generateShareId: () => ids.share,
    });

    await expect(
      service.createShare({
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        actorId: 'actor-publisher',
        artifactId: ids.artifact,
        target: { mode: 'pinned', revisionId: ids.secondRevision },
        idempotencyKey: 'pinned-launch-notes',
        requestId: 'request-pinned-share',
      }),
    ).resolves.toMatchObject({
      target: { mode: 'pinned', revisionId: ids.secondRevision },
      replayed: false,
    });
    expect(commitCreate).toHaveBeenCalledOnce();
  });

  it('captures the current revision as the start of shared history', async () => {
    const commitCreate = vi.fn(async (input) => ({
      status: 'committed' as const,
      result: input.result,
    }));
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares: repository({ commitCreate }),
      capabilityCodec,
      clock: () => new Date('2026-08-17T12:00:00.000Z'),
      generateShareId: () => ids.share,
    });

    await expect(
      service.createShare({
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        actorId: 'actor-publisher',
        artifactId: ids.artifact,
        target: { mode: 'latest' },
        revisionAccess: 'shared-history',
        idempotencyKey: 'shared-launch-history',
        requestId: 'request-shared-history',
      }),
    ).resolves.toMatchObject({ revisionAccess: 'shared-history' });
    expect(commitCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({
          revisionAccess: 'shared-history',
          historyFromRevisionNumber: 2,
        }),
      }),
    );
  });

  it('rejects shared history for a pinned share', async () => {
    const shares = repository();
    const commitCreate = vi.spyOn(shares, 'commitCreate');
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares,
      capabilityCodec,
      generateShareId: () => ids.share,
    });

    await expect(
      service.createShare({
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        actorId: 'actor-publisher',
        artifactId: ids.artifact,
        target: { mode: 'pinned', revisionId: ids.secondRevision },
        revisionAccess: 'shared-history',
        idempotencyKey: 'invalid-shared-pinned',
        requestId: 'request-invalid-shared-pinned',
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
      details: [
        { field: 'revisionAccess', reason: 'shared history is available only for Latest shares' },
      ],
    });
    expect(commitCreate).not.toHaveBeenCalled();
  });

  it.each([
    [
      'artifact from another workspace',
      repository({
        async findArtifactForShare() {
          return artifact({ workspaceId: 'workspace-other' });
        },
      }),
      { mode: 'latest' as const },
      'ARTIFACT_NOT_FOUND',
    ],
    [
      'pinned revision from another artifact',
      repository({
        async findManagedRevisionNumbers() {
          return [
            {
              artifactId: 'art_ZZZZZZZZZZZZZZZZZZZZZZ',
              revisionId: ids.secondRevision,
              revisionNumber: 2,
            },
          ];
        },
      }),
      { mode: 'pinned' as const, revisionId: ids.secondRevision },
      'REVISION_NOT_FOUND',
    ],
  ])('rejects %s without mutating share state', async (_case, shares, target, errorCode) => {
    const commitCreate = vi.spyOn(shares, 'commitCreate');
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares,
      capabilityCodec,
      clock: () => new Date('2026-08-17T12:00:00.000Z'),
      generateShareId: () => ids.share,
    });

    await expect(
      service.createShare({
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        actorId: 'actor-publisher',
        artifactId: ids.artifact,
        target,
        idempotencyKey: 'invalid-target',
        requestId: 'request-invalid-target',
      }),
    ).rejects.toMatchObject({ code: errorCode });
    expect(commitCreate).not.toHaveBeenCalled();
  });

  it('lists reusable workspace-scoped links with pinned revision identity', async () => {
    const authorization: unknown[] = [];
    const service = createShareLifecycleService({
      authorizer: {
        async authorize(request) {
          authorization.push(request);
        },
      },
      shares: repository({
        async findManagedRevisionNumbers() {
          return [{ artifactId: ids.artifact, revisionId: ids.secondRevision, revisionNumber: 2 }];
        },
        async listShares() {
          return {
            items: [storedShare({ target: { mode: 'pinned', revisionId: ids.secondRevision } })],
          };
        },
      }),
      capabilityCodec,
    });

    const page = await service.listShares({
      installationId: 'installation-main',
      workspaceId: 'workspace-main',
      actorId: 'actor-reader',
      limit: 25,
    });

    expect(page).toEqual({
      apiVersion: 'v1',
      workspaceId: 'workspace-main',
      items: [
        {
          apiVersion: 'v1',
          workspaceId: 'workspace-main',
          shareId: ids.share,
          artifactId: ids.artifact,
          visibility: 'unlisted',
          accessType: 'protected',
          commentPolicy: 'off',
          revisionAccess: 'target-only',
          target: { mode: 'pinned', revisionId: ids.secondRevision, revisionNumber: 2 },
          createdAt: '2026-08-17T12:00:00.000Z',
          expiresAt: null,
          revokedAt: null,
          status: 'active',
          maxSessions: null,
          sessionsUsed: 0,
          sessionsRemaining: null,
          url: `/s/${ids.share}#${'s'.repeat(43)}`,
        },
      ],
      nextCursor: null,
    });
    expect(authorization).toEqual([
      {
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        actorId: 'actor-reader',
        action: 'revision.read',
      },
    ]);
    expect(page.items[0]).toHaveProperty('url');
    expect(page.items[0]).not.toHaveProperty('createdByActorId');
  });

  it('makes repeated and concurrent revocation idempotent', async () => {
    let current = storedShare();
    const revokeShare = vi.fn(async (request) => {
      if (current.revokedAt !== null) {
        return { status: 'already-revoked' as const, result: current };
      }
      current = {
        ...current,
        revokedAt: request.revokedAt,
        revokedByActorId: request.revokedByActorId,
      };
      return { status: 'revoked' as const, result: current };
    });
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares: repository({
        async findShare() {
          return current;
        },
        revokeShare,
      }),
      capabilityCodec,
      clock: () => new Date('2026-08-17T12:05:00.000Z'),
    });
    const request = {
      installationId: 'installation-main',
      workspaceId: 'workspace-main',
      actorId: 'actor-publisher',
      shareId: ids.share,
    };

    const [first, concurrent] = await Promise.all([
      service.revokeShare(request),
      service.revokeShare(request),
    ]);
    const replayed = await service.revokeShare(request);

    expect(first.revokedAt).toBe('2026-08-17T12:05:00.000Z');
    expect(concurrent).toEqual(first);
    expect(replayed).toEqual(first);
    expect(revokeShare).toHaveBeenCalledTimes(3);
  });
});

describe('share access policies', () => {
  it('updates the share comment policy while preserving the projected management contract', async () => {
    let current = storedShare({ commentPolicy: 'off' });
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares: repository({
        async findShare() {
          return current;
        },
        async setCommentPolicy(request) {
          current = { ...current, commentPolicy: request.commentPolicy };
          return { status: 'updated' as const, result: current };
        },
      }),
      capabilityCodec,
      clock: () => new Date('2026-08-17T12:00:00.000Z'),
    });
    await expect(
      service.setCommentPolicy({
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        actorId: 'actor-publisher',
        shareId: ids.share,
        commentPolicy: 'shared',
      }),
    ).resolves.toMatchObject({ shareId: ids.share, commentPolicy: 'shared' });
  });

  it('reuses active uniqueness winners when concurrent default repair loses the race', async () => {
    const protectedWinner = storedShare({ shareId: 'shr_PPPPPPPPPPPPPPPPPPPPPP' });
    const publicWinner = storedShare({
      shareId: 'shr_QQQQQQQQQQQQQQQQQQQQQQ',
      accessType: 'public',
      publicCode: 'PublicCode12',
    });
    let lookups = 0;
    const commitCreate = vi.fn(async (input) => {
      expect(input.purpose).toBe('artifact-default');
      return { status: 'default-conflict' as const };
    });
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares: repository({
        commitCreate,
        async findArtifactDefaultShares() {
          lookups += 1;
          if (lookups === 1) return { generations: { protected: 0, public: 0 } };
          if (lookups === 2) {
            return {
              protected: protectedWinner,
              generations: { protected: 1, public: 0 },
            };
          }
          return {
            protected: protectedWinner,
            public: publicWinner,
            generations: { protected: 1, public: 1 },
          };
        },
      }),
      capabilityCodec,
      clock: () => new Date('2026-08-18T00:00:00.000Z'),
      generateShareId: () => ids.share,
      generatePublicCode: () => 'OtherCode123',
    });

    await expect(
      service.ensureDefaultShares({
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        actorId: 'actor-publisher',
        artifactId: ids.artifact,
        requestId: 'request-default-race',
      }),
    ).resolves.toMatchObject({
      protected: { shareId: protectedWinner.shareId, accessType: 'protected' },
      public: { shareId: publicWinner.shareId, accessType: 'public' },
    });
    expect(commitCreate).toHaveBeenCalledTimes(2);
  });

  it('replays a permanent Public default with its persisted URL', async () => {
    let now = new Date('2026-08-18T00:00:00.000Z');
    let record: { fingerprint: string; result: StoredShare } | undefined;
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares: repository({
        async findCreateIdempotency() {
          return record;
        },
        async commitCreate(input) {
          record = { fingerprint: input.fingerprint, result: input.result };
          return { status: 'committed', result: input.result };
        },
      }),
      capabilityCodec,
      clock: () => now,
      generateShareId: () => ids.share,
      generatePublicCode: () => 'PublicCode12',
    });
    const request = {
      installationId: 'installation-main',
      workspaceId: 'workspace-main',
      actorId: 'actor-publisher',
      artifactId: ids.artifact,
      accessType: 'public' as const,
      target: { mode: 'latest' as const },
      idempotencyKey: 'public-default',
      requestId: 'request-public',
    };

    const created = await service.createShare(request);
    now = new Date('2027-08-20T00:00:00.000Z');
    const replayed = await service.createShare({ ...request, requestId: 'request-replay' });

    expect(created).toMatchObject({
      accessType: 'public',
      publicCode: 'PublicCode12',
      expiresAt: null,
      url: '/s/PublicCode12',
      replayed: false,
    });
    expect(replayed).toEqual({
      ...created,
      requestId: 'request-replay',
      replayed: true,
      status: 'active',
    });
  });

  it('keeps legacy-equivalent Protected requests on v1 and replays an expired absolute date', async () => {
    let now = new Date('2026-08-18T00:00:00.000Z');
    let record: { fingerprint: string; result: StoredShare } | undefined;
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares: repository({
        async findCreateIdempotency() {
          return record;
        },
        async commitCreate(input) {
          record = { fingerprint: input.fingerprint, result: input.result };
          return { status: 'committed', result: input.result };
        },
      }),
      capabilityCodec,
      clock: () => now,
      generateShareId: () => ids.share,
    });
    const request = {
      installationId: 'installation-main',
      workspaceId: 'workspace-main',
      actorId: 'actor-publisher',
      artifactId: ids.artifact,
      accessType: 'protected' as const,
      target: { mode: 'latest' as const },
      expiresAt: '2026-08-19T00:00:00.000Z',
      idempotencyKey: 'protected-expiring',
      requestId: 'request-protected',
    };
    const created = await service.createShare(request);
    expect(record?.fingerprint).toMatch(/^share-create-request\/v1:/u);
    now = new Date('2026-08-20T00:00:00.000Z');
    await expect(service.createShare({ ...request, requestId: 'request-replay' })).resolves.toEqual(
      {
        ...created,
        requestId: 'request-replay',
        replayed: true,
        status: 'expired',
      },
    );
  });

  it('supports permanent Public links while bounding finite Public expiry', async () => {
    const commits: StoredShare[] = [];
    let suffix = 0;
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares: repository({
        async commitCreate(input) {
          commits.push(input.result);
          return { status: 'committed', result: input.result };
        },
      }),
      capabilityCodec,
      clock: () => new Date('2026-08-18T00:00:00.000Z'),
      generateShareId: () => `shr_${String.fromCodePoint(65 + suffix++).repeat(22)}`,
      generatePublicCode: () => 'PublicCode12',
    });
    const base = {
      installationId: 'installation-main',
      workspaceId: 'workspace-main',
      actorId: 'actor-publisher',
      artifactId: ids.artifact,
      target: { mode: 'latest' as const },
      requestId: 'request-policy',
    };

    await expect(
      service.createShare({
        ...base,
        accessType: 'public',
        expiresIn: 'never',
        idempotencyKey: 'public-never',
      }),
    ).resolves.toMatchObject({ accessType: 'public', expiresAt: null });

    await expect(
      service.createShare({
        ...base,
        accessType: 'public',
        expiresAt: '2026-09-17T00:00:00.000Z',
        idempotencyKey: 'public-inclusive-cap',
      }),
    ).resolves.toMatchObject({ expiresAt: '2026-09-17T00:00:00.000Z' });
    await expect(
      service.createShare({
        ...base,
        accessType: 'public',
        expiresAt: '2026-09-17T00:00:00.001Z',
        idempotencyKey: 'public-over-cap',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      service.createShare({
        ...base,
        accessType: 'public',
        maxSessions: 1,
        idempotencyKey: 'public-limit',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(
      service.createShare({
        ...base,
        accessType: 'protected',
        expiresIn: '7d',
        maxSessions: 5,
        idempotencyKey: 'protected-both',
      }),
    ).resolves.toMatchObject({
      accessType: 'protected',
      expiresAt: '2026-08-25T00:00:00.000Z',
      maxSessions: 5,
      sessionsUsed: 0,
      sessionsRemaining: 5,
    });
    expect(commits).toHaveLength(3);
  });

  it('does not revoke a pinned share when its revision number cannot be read', async () => {
    const revokeShare = vi.fn();
    const pinned = storedShare({ target: { mode: 'pinned', revisionId: ids.secondRevision } });
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares: repository({
        findShare: async () => pinned,
        findManagedRevisionNumbers: async () => {
          throw new Error('database unavailable');
        },
        revokeShare,
      }),
      capabilityCodec,
    });

    await expect(
      service.revokeShare({
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        actorId: 'actor-publisher',
        shareId: pinned.shareId,
      }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(revokeShare).not.toHaveBeenCalled();
  });

  describe('for an artifact in Trash', () => {
    const request = {
      installationId: 'installation-main',
      workspaceId: 'workspace-main',
      actorId: 'actor-publisher',
      artifactId: ids.artifact,
      idempotencyKey: 'share-trashed',
      requestId: 'request-trashed',
    };
    const service = (shares: ShareRepository, authorize = async () => {}) =>
      createShareLifecycleService({
        authorizer: { authorize },
        shares,
        capabilityCodec,
        clock: () => new Date('2026-08-18T00:00:00.000Z'),
        generateShareId: () => ids.share,
      });

    it('recovers the artifact before it creates a valid share', async () => {
      let active = false;
      const recover = vi.fn(async () => {
        active = true;
      });
      const result = await service(
        repository({ findArtifactForShare: async () => (active ? artifact() : undefined) }),
      ).createShare({ ...request, trashed: { artifact: artifact(), recover } });

      expect(result).toMatchObject({ shareId: ids.share, replayed: false });
      expect(recover).toHaveBeenCalledOnce();
    });

    it('creates the share when another request recovered the artifact first', async () => {
      const recover = vi.fn().mockRejectedValue(new ArtifactNotFoundError());
      const result = await service(repository()).createShare({
        ...request,
        trashed: { artifact: artifact(), recover },
      });
      expect(result).toMatchObject({ shareId: ids.share, replayed: false });
    });

    it.each([
      ['an expired date', { expiresAt: '2026-08-17T00:00:00.000Z' }, 'INVALID_REQUEST'],
      [
        'an unknown pinned revision',
        { target: { mode: 'pinned' as const, revisionId: ids.secondRevision } },
        'REVISION_NOT_FOUND',
      ],
      ['another workspace', { workspaceId: 'workspace-other' }, 'ARTIFACT_NOT_FOUND'],
    ])('leaves it in Trash after %s', async (_case, change, code) => {
      const recover = vi.fn();
      await expect(
        service(repository()).createShare({
          ...request,
          ...change,
          trashed: { artifact: artifact(), recover },
        }),
      ).rejects.toMatchObject({ code });
      expect(recover).not.toHaveBeenCalled();
    });

    it('leaves it in Trash when the actor is not authorized', async () => {
      const recover = vi.fn();
      await expect(
        service(repository(), async () => {
          throw new Error('denied');
        }).createShare({ ...request, trashed: { artifact: artifact(), recover } }),
      ).rejects.toThrow('denied');
      expect(recover).not.toHaveBeenCalled();
    });
  });

  it('retries Public selector collisions three times and then reports service failure', async () => {
    let attempts = 0;
    const service = createShareLifecycleService({
      authorizer: { async authorize() {} },
      shares: repository({
        async commitCreate() {
          attempts += 1;
          return { status: 'public-code-conflict' };
        },
      }),
      capabilityCodec,
      clock: () => new Date('2026-08-18T00:00:00.000Z'),
      generateShareId: () => ids.share,
      generatePublicCode: () => 'PublicCode12',
    });

    await expect(
      service.createShare({
        installationId: 'installation-main',
        workspaceId: 'workspace-main',
        actorId: 'actor-publisher',
        artifactId: ids.artifact,
        accessType: 'public',
        target: { mode: 'latest' },
        idempotencyKey: 'public-collision',
        requestId: 'request-collision',
      }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(attempts).toBe(3);
  });

  it('projects lifecycle status with revoked over expired over session limit precedence', () => {
    const now = new Date('2026-08-18T12:00:00.000Z');
    expect(
      shareLifecycleStatus(
        storedShare({
          revokedAt: '2026-08-18T11:00:00.000Z',
          expiresAt: '2026-08-18T10:00:00.000Z',
          maxSessions: 1,
          sessionsUsed: 1,
        }),
        now,
      ),
    ).toBe('revoked');
    expect(
      shareLifecycleStatus(
        storedShare({
          expiresAt: '2026-08-18T10:00:00.000Z',
          maxSessions: 1,
          sessionsUsed: 1,
        }),
        now,
      ),
    ).toBe('expired');
    expect(shareLifecycleStatus(storedShare({ maxSessions: 1, sessionsUsed: 1 }), now)).toBe(
      'session-limit-reached',
    );
  });
});
