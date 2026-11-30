import type {
  DashboardCredentialAction,
  DashboardCredentialGrant,
  DashboardCredentialUpdateRequest,
  DashboardWorkspace,
} from '@shelf/contracts';
import { isWorkspaceId } from '@shelf/contracts';

import {
  AccessCredentialNotFoundError,
  type AccessCredentialService,
  type AccessCredentialSummary,
  type CredentialGrant,
} from './access-credentials.js';
import {
  createWorkspaceAdministrationService,
  InvalidWorkspaceIdError,
  type WorkspaceAdministrationRepository,
} from './workspaces.js';

export interface ManagedAccessCredentialSummary extends AccessCredentialSummary {
  actorName: string;
  grantsUpdatedAt?: Date;
  grants: DashboardCredentialGrant[];
}

export interface ReplaceCredentialGrantsInput extends DashboardCredentialUpdateRequest {
  installationId: string;
  actorId: string;
  credentialId: string;
}

export interface ReplacedCredentialGrants {
  credential: ManagedAccessCredentialSummary;
  removed: boolean;
}

export interface CredentialAdministrationRepository extends WorkspaceAdministrationRepository {
  replaceCredentialGrants(input: ReplaceCredentialGrantsInput): Promise<ReplacedCredentialGrants>;
  listActorGrants(input: { installationId: string; actorId: string }): Promise<CredentialGrant[]>;
  listInstallationCredentialPage(input: {
    installationId: string;
    limit: number;
    cursor?: string;
    workspaceId?: string;
  }): Promise<{ items: ManagedAccessCredentialSummary[]; nextCursor?: string }>;
  findInstallationCredential(
    installationId: string,
    credentialId: string,
  ): Promise<ManagedAccessCredentialSummary | undefined>;
}

export class DashboardGrantDeniedError extends Error {
  constructor() {
    super('The requested credential grant is not held by this actor.');
    this.name = 'DashboardGrantDeniedError';
  }
}

export class InvalidCredentialGrantsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidCredentialGrantsError';
  }
}

export function credentialGrantKey(grant: DashboardCredentialGrant): string {
  return `${grant.workspaceId}\u0000${grant.action}`;
}

export function assertDashboardGrantsHeld(
  heldGrants: DashboardCredentialGrant[],
  requestedGrants: DashboardCredentialGrant[],
): void {
  const held = new Set(heldGrants.map(credentialGrantKey));
  if (requestedGrants.some((grant) => !held.has(credentialGrantKey(grant)))) {
    throw new DashboardGrantDeniedError();
  }
}

export class InvalidCredentialPageError extends Error {
  constructor() {
    super('The credential page request is invalid.');
    this.name = 'InvalidCredentialPageError';
  }
}

export function createDashboardAccessService(options: {
  repository: CredentialAdministrationRepository;
  credentials: AccessCredentialService;
  now?: () => Date;
}) {
  const workspaces = createWorkspaceAdministrationService({
    repository: options.repository,
    ...(options.now === undefined ? {} : { now: options.now }),
  });

  async function grantsFor(input: {
    installationId: string;
    actorId: string;
  }): Promise<CredentialGrant[]> {
    return options.repository.listActorGrants(input);
  }

  return {
    async session(input: { installationId: string; actorId: string }): Promise<{
      actorId: string;
      workspaces: DashboardWorkspace[];
    }> {
      const grants = await grantsFor(input);
      const actionsByWorkspace = new Map<string, Set<DashboardCredentialAction>>();
      for (const grant of grants) {
        const actions = actionsByWorkspace.get(grant.workspaceId) ?? new Set();
        actions.add(grant.action);
        actionsByWorkspace.set(grant.workspaceId, actions);
      }
      return {
        actorId: input.actorId,
        workspaces: [...actionsByWorkspace]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([workspaceId, actions]) => ({
            workspaceId,
            actions: [...actions].sort(),
          })),
      };
    },

    async issue(input: {
      installationId: string;
      actorId: string;
      actorName: string;
      grants: DashboardCredentialGrant[];
      expiresAt?: Date;
    }) {
      assertDashboardGrantsHeld(await grantsFor(input), input.grants);
      const issued = await options.credentials.issueAgent({
        installationId: input.installationId,
        actorName: input.actorName,
        createdByActorId: input.actorId,
        grants: input.grants,
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
      });
      return { ...issued, actorName: input.actorName, grants: input.grants };
    },

    async updateGrants(input: ReplaceCredentialGrantsInput): Promise<ReplacedCredentialGrants> {
      if (input.workspaceId === undefined && input.grants.length === 0) {
        throw new InvalidCredentialGrantsError('Select at least one permission.');
      }
      for (const grants of [input.grants, input.expectedGrants]) {
        if (
          input.workspaceId !== undefined &&
          grants.some((grant) => grant.workspaceId !== input.workspaceId)
        ) {
          throw new InvalidCredentialGrantsError(
            'Select permissions only in the requested workspace.',
          );
        }
        if (new Set(grants.map(credentialGrantKey)).size !== grants.length) {
          throw new InvalidCredentialGrantsError('Remove duplicates.');
        }
      }
      if (input.expectedGrants.length === 0) {
        throw new InvalidCredentialGrantsError('The previous permissions are required.');
      }
      return options.repository.replaceCredentialGrants(input);
    },

    async list(input: {
      installationId: string;
      actorId: string;
      limit: number;
      cursor?: string;
      workspaceId?: string;
    }) {
      if (
        input.workspaceId !== undefined &&
        !(await grantsFor(input)).some((grant) => grant.workspaceId === input.workspaceId)
      ) {
        throw new DashboardGrantDeniedError();
      }
      return options.repository.listInstallationCredentialPage({
        installationId: input.installationId,
        limit: input.limit,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      });
    },

    async createWorkspace(input: {
      installationId: string;
      actorId: string;
      workspaceId: string;
    }): Promise<{ workspaceId: string; actions: DashboardCredentialAction[] }> {
      if (!isWorkspaceId(input.workspaceId)) throw new InvalidWorkspaceIdError();
      const created = await options.repository.createOwnedWorkspace({
        ...input,
        createdAt: new Date(),
      });
      return { workspaceId: created.workspaceId, actions: [...created.actions] };
    },

    async deleteWorkspace(input: {
      installationId: string;
      actorId: string;
      workspaceId: string;
    }): Promise<{ workspaceId: string; deleted: true; alreadyDeleted: boolean }> {
      return workspaces.delete({
        owner: { installationId: input.installationId, actorId: input.actorId },
        workspaceId: input.workspaceId,
      });
    },

    async revoke(input: {
      installationId: string;
      actorId: string;
      credentialId: string;
    }): Promise<{ credentialId: string; revoked: true; alreadyRevoked: boolean }> {
      const credential = await options.repository.findInstallationCredential(
        input.installationId,
        input.credentialId,
      );
      if (credential === undefined) throw new AccessCredentialNotFoundError();
      if (credential.revokedAt !== undefined) {
        return { credentialId: input.credentialId, revoked: true, alreadyRevoked: true };
      }
      const revoked = await options.credentials.revoke({
        credentialId: input.credentialId,
        revokedByActorId: input.actorId,
      });
      if (revoked) {
        return { credentialId: input.credentialId, revoked: true, alreadyRevoked: false };
      }
      const current = await options.repository.findInstallationCredential(
        input.installationId,
        input.credentialId,
      );
      if (current?.revokedAt !== undefined) {
        return { credentialId: input.credentialId, revoked: true, alreadyRevoked: true };
      }
      throw new AccessCredentialNotFoundError();
    },
  };
}

export type DashboardAccessService = ReturnType<typeof createDashboardAccessService>;
