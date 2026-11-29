import { READ_REVISION_OPERATION } from '@shelf/contracts';
import {
  AuthorizationDeniedError,
  type LiveAccessPolicy,
  type LiveArtifactAccessReader,
  type LiveAuthority,
  type ShareRepository,
  shareLifecycleStatus,
} from '@shelf/core';

import type { ShelfAppDependencies } from '../app.js';

export function createLiveAccessPolicy(
  dependencies: Pick<ShelfAppDependencies, 'authorizer' | 'shareRepository' | 'shareClock'>,
  reader: LiveArtifactAccessReader,
): LiveAccessPolicy {
  const clock = dependencies.shareClock ?? (() => new Date());
  return {
    async authorize(request, authority, signal) {
      signal?.throwIfAborted();
      const artifact = await reader.findActiveLiveArtifact(request.artifactId, signal);
      if (artifact === undefined || artifact.engine !== request.engine) return undefined;

      if ('shareId' in authority) {
        if (request.permission !== 'view') return undefined;
        const share = await findLiveShare(dependencies.shareRepository, authority);
        const now = clock();
        if (
          share === undefined ||
          share.artifactId !== request.artifactId ||
          share.installationId !== artifact.installationId ||
          share.workspaceId !== artifact.workspaceId ||
          share.target.mode !== 'latest'
        )
          return undefined;

        const status = shareLifecycleStatus(share, now);
        if (
          status !== 'active' &&
          !(status === 'session-limit-reached' && authority.kind === 'protected-session')
        ) {
          return undefined;
        }
        const expiresAt = Math.min(
          share.expiresAt === null ? Infinity : Date.parse(share.expiresAt),
          authority.kind === 'protected-session' ? authority.expiresAt : Infinity,
        );
        if (expiresAt <= now.getTime()) return undefined;
        return { epoch: artifact.epoch, ...(Number.isFinite(expiresAt) ? { expiresAt } : {}) };
      }

      if (
        authority.installationId !== artifact.installationId ||
        (authority.expiresAt !== undefined && authority.expiresAt <= clock().getTime()) ||
        !(await authority.isActive())
      )
        return undefined;

      if (request.permission === 'edit') {
        if (
          (artifact.editMode === 'locked' && authority.kind === 'human-session') ||
          !(await reader.mayEdit(artifact, authority, signal))
        )
          return undefined;
      } else {
        try {
          await dependencies.authorizer.authorize(
            {
              installationId: artifact.installationId,
              workspaceId: artifact.workspaceId,
              actorId: authority.actorId,
              action: READ_REVISION_OPERATION,
            },
            signal,
          );
        } catch (error) {
          if (error instanceof AuthorizationDeniedError) return undefined;
          throw error;
        }
      }
      return {
        epoch: artifact.epoch,
        ...(authority.expiresAt === undefined ? {} : { expiresAt: authority.expiresAt }),
      };
    },
  };
}

async function findLiveShare(
  shares: ShareRepository,
  authority: Extract<LiveAuthority, { shareId: string }>,
) {
  const share =
    authority.kind === 'protected-session'
      ? await shares.findShare(authority.shareId)
      : await shares.findShareByPublicCode(authority.selector);
  if (share?.shareId !== authority.shareId) return undefined;
  if (authority.kind === 'protected-session') {
    return share.accessType === 'protected' ? share : undefined;
  }
  return share.accessType === 'public' && share.publicCode === authority.selector
    ? share
    : undefined;
}
