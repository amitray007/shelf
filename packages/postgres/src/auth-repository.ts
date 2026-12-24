import {
  AccessCredentialNotFoundError,
  type AccessCredentialRepository,
  type AccessCredentialSummary,
  assertDashboardGrantsHeld,
  type AuthEvent,
  type AuthenticateCredentialInput,
  type AuthenticatedActor,
  type CreateActorCredentialInput,
  type CreateHumanActorInput,
  type CreateRotatedCredentialInput,
  type CredentialAuthorization,
  type CredentialGrant,
  credentialGrantKey,
  DashboardGrantDeniedError,
  type HumanActorIdentity,
  InvalidCredentialGrantsError,
  InvalidCredentialPageError,
  type ManagedAccessCredentialSummary,
  OWNER_WORKSPACE_ACTIONS,
  type ReplaceCredentialGrantsInput,
  type ReplacedCredentialGrants,
  type RevokeCredentialInput,
  type RotatedCredentialActor,
  WorkspaceAlreadyExistsError,
  WorkspaceNotEmptyError,
} from '@shelf/auth';
import { sql, type Transaction } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';

import type { ShelfPostgresDatabase, ShelfPostgresSchema } from './database.js';

type DatabaseExecutor = ShelfPostgresDatabase | Transaction<ShelfPostgresSchema>;

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (
      typeof current === 'object' &&
      current !== null &&
      'code' in current &&
      current.code === '23505'
    ) {
      return true;
    }
    current =
      typeof current === 'object' && current !== null && 'cause' in current
        ? current.cause
        : undefined;
  }
  return false;
}

export type InstallationCredentialSummary = ManagedAccessCredentialSummary;

interface CredentialPageCursor {
  createdAt: Date;
  credentialId: string;
}

function credentialPageCursor(value: string): CredentialPageCursor | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Object.keys(parsed).length !== 2 ||
      !('createdAt' in parsed) ||
      typeof parsed.createdAt !== 'string' ||
      !('credentialId' in parsed) ||
      typeof parsed.credentialId !== 'string' ||
      !/^crd_[A-Za-z0-9_-]{22}$/.test(parsed.credentialId)
    ) {
      return undefined;
    }
    const createdAt = new Date(parsed.createdAt);
    if (!Number.isFinite(createdAt.valueOf()) || createdAt.toISOString() !== parsed.createdAt) {
      return undefined;
    }
    return { createdAt, credentialId: parsed.credentialId };
  } catch {
    return undefined;
  }
}

function encodeCredentialPageCursor(value: CredentialPageCursor): string {
  return Buffer.from(
    JSON.stringify({ createdAt: value.createdAt.toISOString(), credentialId: value.credentialId }),
    'utf8',
  ).toString('base64url');
}

async function appendEvent(
  database: DatabaseExecutor,
  event: Omit<AuthEvent, 'credentialId'> & { credentialId?: string },
): Promise<void> {
  await database
    .insertInto('shelf_auth_events')
    .values({
      event_type: event.eventType,
      installation_id: event.installationId,
      actor_id: event.actorId,
      credential_id: event.credentialId ?? null,
      performed_by_actor_id: event.performedByActorId,
      occurred_at: event.occurredAt,
    })
    .execute();
}

function credentialSummary(row: {
  credential_id: string;
  actor_id: string;
  created_at: Date;
  expires_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
}): AccessCredentialSummary {
  return {
    credentialId: row.credential_id,
    actorId: row.actor_id,
    createdAt: row.created_at,
    ...(row.expires_at === null ? {} : { expiresAt: row.expires_at }),
    ...(row.revoked_at === null ? {} : { revokedAt: row.revoked_at }),
    ...(row.last_used_at === null ? {} : { lastUsedAt: row.last_used_at }),
  };
}

function credentialDetails(
  row: Parameters<typeof credentialSummary>[0] & {
    actor_name: string;
    grants: InstallationCredentialSummary['grants'];
    grants_updated_at: Date | null;
  },
): InstallationCredentialSummary {
  return {
    ...credentialSummary(row),
    actorName: row.actor_name,
    grants: row.grants,
    ...(row.grants_updated_at === null ? {} : { grantsUpdatedAt: row.grants_updated_at }),
  };
}

async function hasActiveArtifacts(
  database: ShelfPostgresDatabase | Transaction<ShelfPostgresSchema>,
  scope: { installationId: string; workspaceId: string },
): Promise<boolean> {
  const found = await database
    .selectFrom('shelf_artifacts')
    .select('artifact_id')
    .where('installation_id', '=', scope.installationId)
    .where('workspace_id', '=', scope.workspaceId)
    .where('deleted_at', 'is', null)
    .limit(1)
    .executeTakeFirst();
  return found !== undefined;
}

export class PostgresAuthRepository implements AccessCredentialRepository {
  readonly #database: ShelfPostgresDatabase;

  constructor(database: ShelfPostgresDatabase) {
    this.#database = database;
  }

  async withOwnerBootstrapLock<T>(installationId: string, operation: () => Promise<T>): Promise<T> {
    return this.#database.connection().execute(async (connection) => {
      await sql`select pg_advisory_lock(hashtextextended(${installationId}, 0))`.execute(
        connection,
      );
      try {
        return await operation();
      } finally {
        await sql`select pg_advisory_unlock(hashtextextended(${installationId}, 0))`.execute(
          connection,
        );
      }
    });
  }

  async createHumanActor(input: CreateHumanActorInput): Promise<void> {
    await this.#database.transaction().execute(async (transaction) => {
      await transaction
        .insertInto('shelf_actors')
        .values({
          actor_id: input.actorId,
          installation_id: input.installationId,
          actor_kind: 'human',
          actor_name: input.actorName,
          auth_user_id: input.authUserId,
          created_by_actor_id: null,
          created_at: input.createdAt,
          disabled_at: null,
        })
        .execute();
      await appendEvent(transaction, {
        eventType: 'human-actor.created',
        installationId: input.installationId,
        actorId: input.actorId,
        performedByActorId: input.actorId,
        occurredAt: input.createdAt,
      });
      if (input.grants !== undefined && input.grants.length > 0) {
        const workspaceIds = [...new Set(input.grants.map((grant) => grant.workspaceId))];
        await transaction
          .insertInto('shelf_workspaces')
          .values(
            workspaceIds.map((workspaceId) => ({
              installation_id: input.installationId,
              workspace_id: workspaceId,
              created_by_actor_id: input.actorId,
              created_at: input.createdAt,
            })),
          )
          .onConflict((conflict) =>
            conflict.columns(['installation_id', 'workspace_id']).doNothing(),
          )
          .execute();
        await transaction
          .insertInto('shelf_actor_grants')
          .values(
            input.grants.map((grant) => ({
              installation_id: input.installationId,
              actor_id: input.actorId,
              workspace_id: grant.workspaceId,
              action: grant.action,
              granted_by_actor_id: input.actorId,
              granted_at: input.createdAt,
            })),
          )
          .execute();
      }
    });
  }

  async findHumanActorByAuthUserId(authUserId: string): Promise<HumanActorIdentity | undefined> {
    const actor = await this.#database
      .selectFrom('shelf_actors')
      .select(['installation_id', 'actor_id'])
      .where('auth_user_id', '=', authUserId)
      .where('actor_kind', '=', 'human')
      .where('disabled_at', 'is', null)
      .executeTakeFirst();
    return actor === undefined
      ? undefined
      : { installationId: actor.installation_id, actorId: actor.actor_id };
  }

  async findHumanOwnerByInstallationId(
    installationId: string,
  ): Promise<HumanActorIdentity | undefined> {
    const actor = await this.#database
      .selectFrom('shelf_actors')
      .select(['installation_id', 'actor_id'])
      .where('installation_id', '=', installationId)
      .where('actor_kind', '=', 'human')
      .where('disabled_at', 'is', null)
      .executeTakeFirst();
    return actor === undefined
      ? undefined
      : { installationId: actor.installation_id, actorId: actor.actor_id };
  }

  async resetHumanOwner(input: {
    installationId: string;
    actorName: string;
    email: string;
    name: string;
    passwordHash: string;
  }) {
    return this.#database.transaction().execute(async (transaction) => {
      const owner = await transaction
        .selectFrom('shelf_actors')
        .select(['actor_id', 'auth_user_id'])
        .where('installation_id', '=', input.installationId)
        .where('actor_kind', '=', 'human')
        .where('disabled_at', 'is', null)
        .executeTakeFirst();
      if (owner?.auth_user_id === null || owner === undefined) return undefined;

      const user = await sql<{ id: string }>`
        update auth."user"
        set email = ${input.email}, name = ${input.name}, "updatedAt" = current_timestamp
        where id = ${owner.auth_user_id}
        returning id
      `.execute(transaction);
      const account = await sql<{ id: string }>`
        update auth."account"
        set password = ${input.passwordHash}, "updatedAt" = current_timestamp
        where "userId" = ${owner.auth_user_id} and "providerId" = 'credential'
        returning id
      `.execute(transaction);
      if (user.rows.length !== 1 || account.rows.length !== 1) {
        throw new Error('The owner authentication records are incomplete.');
      }

      await transaction
        .updateTable('shelf_actors')
        .set({ actor_name: input.actorName })
        .where('installation_id', '=', input.installationId)
        .where('actor_id', '=', owner.actor_id)
        .executeTakeFirstOrThrow();
      await sql`delete from auth."session" where "userId" = ${owner.auth_user_id}`.execute(
        transaction,
      );

      return {
        installationId: input.installationId,
        actorId: owner.actor_id,
        email: input.email,
        name: input.name,
      };
    });
  }

  async createActorCredential(input: CreateActorCredentialInput): Promise<void> {
    await this.#database.transaction().execute(async (transaction) => {
      await transaction
        .insertInto('shelf_actors')
        .values({
          actor_id: input.actorId,
          installation_id: input.installationId,
          actor_kind: 'service',
          actor_name: input.actorName,
          auth_user_id: null,
          created_by_actor_id: input.createdByActorId,
          created_at: input.createdAt,
          disabled_at: null,
        })
        .execute();
      await transaction
        .insertInto('shelf_access_credentials')
        .values({
          credential_id: input.credentialId,
          installation_id: input.installationId,
          actor_id: input.actorId,
          digest: input.digest,
          created_by_actor_id: input.createdByActorId,
          created_at: input.createdAt,
          expires_at: input.expiresAt ?? null,
          revoked_at: null,
          revoked_by_actor_id: null,
          last_used_at: null,
        })
        .execute();
      if (input.grants.length > 0) {
        await transaction
          .insertInto('shelf_credential_grants')
          .values(
            input.grants.map((grant) => ({
              credential_id: input.credentialId,
              workspace_id: grant.workspaceId,
              action: grant.action,
            })),
          )
          .execute();
        await transaction
          .insertInto('shelf_actor_grants')
          .values(
            input.grants.map((grant) => ({
              installation_id: grant.installationId,
              actor_id: grant.actorId,
              workspace_id: grant.workspaceId,
              action: grant.action,
              granted_by_actor_id: input.createdByActorId,
              granted_at: input.createdAt,
            })),
          )
          .execute();
      }
      await appendEvent(transaction, {
        eventType: 'access-credential.issued',
        installationId: input.installationId,
        actorId: input.actorId,
        credentialId: input.credentialId,
        performedByActorId: input.createdByActorId,
        occurredAt: input.createdAt,
      });
    });
  }

  async authenticateCredential(
    input: AuthenticateCredentialInput,
  ): Promise<AuthenticatedActor | undefined> {
    const result = await sql<{
      installation_id: string;
      actor_id: string;
      credential_id: string;
      actor_name: string;
    }>`
      update shelf_access_credentials as credential
      set last_used_at = ${input.usedAt}
      from shelf_actors as actor
      where credential.credential_id = ${input.credentialId}
        and credential.digest = ${input.digest}
        and credential.revoked_at is null
        and (credential.expires_at is null or credential.expires_at > ${input.usedAt})
        and actor.actor_id = credential.actor_id
        and actor.installation_id = credential.installation_id
        and actor.disabled_at is null
      returning credential.installation_id, credential.actor_id, credential.credential_id, actor.actor_name
    `.execute(this.#database);
    const row = result.rows[0];
    if (row === undefined) return undefined;
    return {
      installationId: row.installation_id,
      actorId: row.actor_id,
      credentialId: row.credential_id,
      displayName: row.actor_name,
      authenticationMethod: 'access-credential',
    };
  }

  async hasGrant(grant: CredentialAuthorization): Promise<boolean> {
    if (typeof grant.credentialId === 'string') {
      const found = await this.#database
        .selectFrom('shelf_credential_grants as grant')
        .innerJoin(
          'shelf_access_credentials as credential',
          'credential.credential_id',
          'grant.credential_id',
        )
        .innerJoin('shelf_actors as actor', 'actor.actor_id', 'credential.actor_id')
        .select('credential.credential_id')
        .where('credential.credential_id', '=', grant.credentialId)
        .where('credential.installation_id', '=', grant.installationId)
        .where('credential.actor_id', '=', grant.actorId)
        .where('credential.revoked_at', 'is', null)
        .where('actor.disabled_at', 'is', null)
        .where('grant.workspace_id', '=', grant.workspaceId)
        .where('grant.action', '=', grant.action)
        .executeTakeFirst();
      return found !== undefined;
    }
    const actorGrants = this.#database
      .selectFrom('shelf_actor_grants as actor_grant')
      .innerJoin('shelf_actors as actor', 'actor.actor_id', 'actor_grant.actor_id')
      .select('actor_grant.actor_id')
      .where('actor_grant.installation_id', '=', grant.installationId)
      .where('actor_grant.actor_id', '=', grant.actorId)
      .where('actor_grant.workspace_id', '=', grant.workspaceId)
      .where('actor_grant.action', '=', grant.action)
      .where('actor.disabled_at', 'is', null);
    const scopedGrants =
      grant.credentialId === null
        ? actorGrants.where('actor.actor_kind', '=', 'human')
        : actorGrants;
    return (await scopedGrants.executeTakeFirst()) !== undefined;
  }

  async listActorGrants(
    input: { installationId: string; actorId: string },
    database: DatabaseExecutor = this.#database,
  ): Promise<CredentialGrant[]> {
    const rows = await database
      .selectFrom('shelf_actor_grants as actor_grant')
      .innerJoin('shelf_actors as actor', 'actor.actor_id', 'actor_grant.actor_id')
      .select([
        'actor_grant.installation_id',
        'actor_grant.actor_id',
        'actor_grant.workspace_id',
        'actor_grant.action',
      ])
      .where('actor_grant.installation_id', '=', input.installationId)
      .where('actor_grant.actor_id', '=', input.actorId)
      .where('actor.disabled_at', 'is', null)
      .where((builder) =>
        builder.not(
          builder.exists(
            builder
              .selectFrom('shelf_workspaces as workspace')
              .select('workspace.workspace_id')
              .whereRef('workspace.installation_id', '=', 'actor_grant.installation_id')
              .whereRef('workspace.workspace_id', '=', 'actor_grant.workspace_id')
              .where('workspace.deleted_at', 'is not', null),
          ),
        ),
      )
      .orderBy('actor_grant.workspace_id')
      .orderBy('actor_grant.action')
      .execute();
    return rows.map((row) => ({
      installationId: row.installation_id,
      actorId: row.actor_id,
      workspaceId: row.workspace_id,
      action: row.action,
    }));
  }

  async workspaceExists(input: { installationId: string; workspaceId: string }): Promise<boolean> {
    const found = await this.#database
      .selectFrom('shelf_workspaces')
      .select('workspace_id')
      .where('installation_id', '=', input.installationId)
      .where('workspace_id', '=', input.workspaceId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    return found !== undefined;
  }

  workspaceHasActiveArtifacts(input: {
    installationId: string;
    workspaceId: string;
  }): Promise<boolean> {
    return hasActiveArtifacts(this.#database, input);
  }

  async softDeleteWorkspace(input: {
    installationId: string;
    actorId: string;
    workspaceId: string;
    deletedAt: Date;
  }): Promise<{ workspaceId: string; alreadyDeleted: boolean } | undefined> {
    return this.#database.transaction().execute(async (transaction) => {
      const workspace = await transaction
        .selectFrom('shelf_workspaces')
        .select(['workspace_id', 'deleted_at'])
        .where('installation_id', '=', input.installationId)
        .where('workspace_id', '=', input.workspaceId)
        .forUpdate()
        .executeTakeFirst();
      if (workspace === undefined) return undefined;
      if (workspace.deleted_at !== null) {
        return { workspaceId: workspace.workspace_id, alreadyDeleted: true };
      }
      if (await hasActiveArtifacts(transaction, input)) throw new WorkspaceNotEmptyError();
      await transaction
        .updateTable('shelf_workspaces')
        .set({ deleted_at: input.deletedAt, deleted_by_actor_id: input.actorId })
        .where('installation_id', '=', input.installationId)
        .where('workspace_id', '=', input.workspaceId)
        .executeTakeFirstOrThrow();
      await appendEvent(transaction, {
        eventType: 'workspace.deleted',
        installationId: input.installationId,
        actorId: input.actorId,
        performedByActorId: input.actorId,
        occurredAt: input.deletedAt,
      });
      return { workspaceId: workspace.workspace_id, alreadyDeleted: false };
    });
  }

  async createOwnedWorkspace(input: {
    installationId: string;
    actorId: string;
    workspaceId: string;
    createdAt: Date;
  }): Promise<{ workspaceId: string; actions: typeof OWNER_WORKSPACE_ACTIONS }> {
    try {
      await this.#database.transaction().execute(async (transaction) => {
        await transaction
          .insertInto('shelf_workspaces')
          .values({
            installation_id: input.installationId,
            workspace_id: input.workspaceId,
            created_by_actor_id: input.actorId,
            created_at: input.createdAt,
          })
          .execute();
        await transaction
          .insertInto('shelf_actor_grants')
          .values(
            OWNER_WORKSPACE_ACTIONS.map((action) => ({
              installation_id: input.installationId,
              actor_id: input.actorId,
              workspace_id: input.workspaceId,
              action,
              granted_by_actor_id: input.actorId,
              granted_at: input.createdAt,
            })),
          )
          .onConflict((conflict) =>
            conflict.columns(['installation_id', 'actor_id', 'workspace_id', 'action']).doNothing(),
          )
          .execute();
        await appendEvent(transaction, {
          eventType: 'workspace.created',
          installationId: input.installationId,
          actorId: input.actorId,
          performedByActorId: input.actorId,
          occurredAt: input.createdAt,
        });
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new WorkspaceAlreadyExistsError();
      throw error;
    }
    return { workspaceId: input.workspaceId, actions: OWNER_WORKSPACE_ACTIONS };
  }

  async grantOwnerAction(input: {
    installationId: string;
    actorId: string;
    workspaceId: string;
    action: CredentialGrant['action'];
    grantedAt: Date;
  }): Promise<void> {
    await this.#database
      .insertInto('shelf_actor_grants')
      .values({
        installation_id: input.installationId,
        actor_id: input.actorId,
        workspace_id: input.workspaceId,
        action: input.action,
        granted_by_actor_id: input.actorId,
        granted_at: input.grantedAt,
      })
      .onConflict((conflict) =>
        conflict.columns(['installation_id', 'actor_id', 'workspace_id', 'action']).doNothing(),
      )
      .execute();
  }

  async createRotatedCredential(
    input: CreateRotatedCredentialInput,
  ): Promise<RotatedCredentialActor | undefined> {
    return this.#database.transaction().execute(async (transaction) => {
      const previous = await transaction
        .selectFrom('shelf_access_credentials as credential')
        .innerJoin('shelf_actors as actor', 'actor.actor_id', 'credential.actor_id')
        .select(['credential.installation_id', 'credential.actor_id'])
        .where('credential.credential_id', '=', input.previousCredentialId)
        .where('credential.revoked_at', 'is', null)
        .where('actor.disabled_at', 'is', null)
        .forUpdate('credential')
        .executeTakeFirst();
      if (previous === undefined) return undefined;
      await transaction
        .insertInto('shelf_access_credentials')
        .values({
          credential_id: input.credentialId,
          installation_id: previous.installation_id,
          actor_id: previous.actor_id,
          digest: input.digest,
          created_by_actor_id: input.rotatedByActorId,
          created_at: input.createdAt,
          expires_at: input.expiresAt ?? null,
          revoked_at: null,
          revoked_by_actor_id: null,
          last_used_at: null,
        })
        .execute();
      await transaction
        .insertInto('shelf_credential_grants')
        .columns(['credential_id', 'workspace_id', 'action'])
        .expression((builder) =>
          builder
            .selectFrom('shelf_credential_grants')
            .select([builder.val(input.credentialId).as('credential_id'), 'workspace_id', 'action'])
            .where('credential_id', '=', input.previousCredentialId),
        )
        .execute();
      await appendEvent(transaction, {
        eventType: 'access-credential.rotated',
        installationId: previous.installation_id,
        actorId: previous.actor_id,
        credentialId: input.credentialId,
        performedByActorId: input.rotatedByActorId,
        occurredAt: input.createdAt,
      });
      return { installationId: previous.installation_id, actorId: previous.actor_id };
    });
  }

  async revokeCredential(input: RevokeCredentialInput): Promise<boolean> {
    return this.#database.transaction().execute(async (transaction) => {
      const revoked = await transaction
        .updateTable('shelf_access_credentials')
        .set({ revoked_at: input.revokedAt, revoked_by_actor_id: input.revokedByActorId })
        .where('credential_id', '=', input.credentialId)
        .where('revoked_at', 'is', null)
        .returning(['installation_id', 'actor_id'])
        .executeTakeFirst();
      if (revoked === undefined) return false;
      await appendEvent(transaction, {
        eventType: 'access-credential.revoked',
        installationId: revoked.installation_id,
        actorId: revoked.actor_id,
        credentialId: input.credentialId,
        performedByActorId: input.revokedByActorId,
        occurredAt: input.revokedAt,
      });
      return true;
    });
  }

  async listActorCredentials(actorId: string): Promise<AccessCredentialSummary[]> {
    const rows = await this.#database
      .selectFrom('shelf_access_credentials')
      .select([
        'credential_id',
        'actor_id',
        'created_at',
        'expires_at',
        'revoked_at',
        'last_used_at',
      ])
      .where('actor_id', '=', actorId)
      .orderBy('created_at')
      .orderBy('credential_id')
      .execute();
    return rows.map(credentialSummary);
  }

  #credentialDetails(database: DatabaseExecutor = this.#database) {
    return database
      .selectFrom('shelf_access_credentials as credential')
      .innerJoin('shelf_actors as actor', 'actor.actor_id', 'credential.actor_id')
      .select([
        'credential.credential_id',
        'credential.actor_id',
        'credential.created_by_actor_id',
        'actor.actor_name',
        'actor.disabled_at',
        'credential.created_at',
        'credential.expires_at',
        'credential.revoked_at',
        'credential.last_used_at',
      ])
      .select((builder) => [
        jsonArrayFrom(
          builder
            .selectFrom('shelf_credential_grants as grant')
            .select(['grant.workspace_id as workspaceId', 'grant.action'])
            .whereRef('grant.credential_id', '=', 'credential.credential_id')
            .orderBy('grant.workspace_id')
            .orderBy('grant.action'),
        ).as('grants'),
        builder
          .selectFrom('shelf_auth_events as event')
          .select('event.occurred_at')
          .whereRef('event.credential_id', '=', 'credential.credential_id')
          .where('event.event_type', '=', 'access-credential.grants-updated')
          .orderBy('event.event_sequence', 'desc')
          .limit(1)
          .as('grants_updated_at'),
      ]);
  }

  async listInstallationCredentials(
    installationId: string,
  ): Promise<InstallationCredentialSummary[]> {
    const rows = await this.#credentialDetails()
      .where('credential.installation_id', '=', installationId)
      .orderBy('credential.created_at')
      .orderBy('credential.credential_id')
      .execute();
    return rows.map(credentialDetails);
  }

  async listInstallationCredentialPage(input: {
    installationId: string;
    limit: number;
    cursor?: string;
    workspaceId?: string;
  }): Promise<{ items: InstallationCredentialSummary[]; nextCursor?: string }> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
      throw new Error('Credential page limit must be between 1 and 100.');
    }
    const cursor = input.cursor === undefined ? undefined : credentialPageCursor(input.cursor);
    if (input.cursor !== undefined && cursor === undefined) {
      throw new InvalidCredentialPageError();
    }
    let query = this.#credentialDetails()
      .where('credential.installation_id', '=', input.installationId)
      .orderBy('credential.created_at', 'desc')
      .orderBy('credential.credential_id', 'desc')
      .limit(input.limit + 1);
    const workspaceId = input.workspaceId;
    if (workspaceId !== undefined) {
      query = query.where(({ exists, selectFrom }) =>
        exists(
          selectFrom('shelf_credential_grants as scoped_grant')
            .select('scoped_grant.credential_id')
            .whereRef('scoped_grant.credential_id', '=', 'credential.credential_id')
            .where('scoped_grant.workspace_id', '=', workspaceId),
        ),
      );
    }
    if (cursor !== undefined) {
      query = query.where((expression) =>
        expression.or([
          expression('credential.created_at', '<', cursor.createdAt),
          expression.and([
            expression('credential.created_at', '=', cursor.createdAt),
            expression('credential.credential_id', '<', cursor.credentialId),
          ]),
        ]),
      );
    }
    const rows = await query.execute();
    const pageRows = rows.slice(0, input.limit);
    const last = pageRows.at(-1);
    return {
      items: pageRows.map(credentialDetails),
      ...(rows.length <= input.limit || last === undefined
        ? {}
        : {
            nextCursor: encodeCredentialPageCursor({
              createdAt: last.created_at,
              credentialId: last.credential_id,
            }),
          }),
    };
  }

  async findInstallationCredential(
    installationId: string,
    credentialId: string,
  ): Promise<InstallationCredentialSummary | undefined> {
    const row = await this.#credentialDetails()
      .where('credential.installation_id', '=', installationId)
      .where('credential.credential_id', '=', credentialId)
      .executeTakeFirst();
    return row === undefined ? undefined : credentialDetails(row);
  }

  async replaceCredentialGrants(
    input: ReplaceCredentialGrantsInput,
  ): Promise<ReplacedCredentialGrants> {
    return this.#database.transaction().execute(async (transaction) => {
      // Lock before reading grant rows so a waiting editor sees the latest committed set.
      const locked = await transaction
        .selectFrom('shelf_access_credentials')
        .select('credential_id')
        .where('installation_id', '=', input.installationId)
        .where('credential_id', '=', input.credentialId)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) throw new DashboardGrantDeniedError();
      const row = await this.#credentialDetails(transaction)
        .where('credential.credential_id', '=', locked.credential_id)
        .executeTakeFirstOrThrow();
      if (row.created_by_actor_id !== input.actorId) throw new DashboardGrantDeniedError();
      const now = new Date();
      if (
        row.revoked_at !== null ||
        row.disabled_at !== null ||
        (row.expires_at !== null && row.expires_at <= now)
      ) {
        throw new AccessCredentialNotFoundError();
      }
      const workspaceId = input.workspaceId;
      const heldGrants = await this.listActorGrants(input, transaction);
      if (
        workspaceId !== undefined &&
        !heldGrants.some((grant) => grant.workspaceId === workspaceId)
      ) {
        throw new DashboardGrantDeniedError();
      }
      assertDashboardGrantsHeld(heldGrants, input.grants);
      const scopedGrants =
        workspaceId === undefined
          ? row.grants
          : row.grants.filter((grant) => grant.workspaceId === workspaceId);
      const untouchedGrants =
        workspaceId === undefined
          ? []
          : row.grants.filter((grant) => grant.workspaceId !== workspaceId);
      const previous = new Set(scopedGrants.map(credentialGrantKey));
      if (
        previous.size !== input.expectedGrants.length ||
        input.expectedGrants.some((grant) => !previous.has(credentialGrantKey(grant)))
      ) {
        throw new InvalidCredentialGrantsError(
          'Permissions changed since you opened this dialog. Close it and try again.',
        );
      }
      const next = new Set(input.grants.map(credentialGrantKey));
      const removed = scopedGrants.some((grant) => !next.has(credentialGrantKey(grant)));
      if (!removed && next.size === previous.size)
        return { credential: credentialDetails(row), removed };

      const grants = [...untouchedGrants, ...input.grants];
      if (grants.length === 0) {
        throw new InvalidCredentialGrantsError('A credential must have at least one permission.');
      }
      if (grants.length > 200) {
        throw new InvalidCredentialGrantsError('A credential can have at most 200 permissions.');
      }
      let deletion = transaction
        .deleteFrom('shelf_credential_grants')
        .where('credential_id', '=', input.credentialId);
      if (workspaceId !== undefined) deletion = deletion.where('workspace_id', '=', workspaceId);
      await deletion.execute();
      if (input.grants.length > 0) {
        await transaction
          .insertInto('shelf_credential_grants')
          .values(
            input.grants.map((grant) => ({
              credential_id: input.credentialId,
              workspace_id: workspaceId ?? grant.workspaceId,
              action: grant.action,
            })),
          )
          .execute();
      }
      await appendEvent(transaction, {
        eventType: 'access-credential.grants-updated',
        installationId: input.installationId,
        actorId: row.actor_id,
        credentialId: input.credentialId,
        performedByActorId: input.actorId,
        occurredAt: now,
      });
      return {
        credential: { ...credentialDetails(row), grants, grantsUpdatedAt: now },
        removed,
      };
    });
  }

  async listAuthEvents(installationId: string): Promise<AuthEvent[]> {
    const rows = await this.#database
      .selectFrom('shelf_auth_events')
      .select([
        'event_type',
        'installation_id',
        'actor_id',
        'credential_id',
        'performed_by_actor_id',
        'occurred_at',
      ])
      .where('installation_id', '=', installationId)
      .orderBy('event_sequence')
      .execute();
    return rows.map((row) => ({
      eventType: row.event_type,
      installationId: row.installation_id,
      actorId: row.actor_id,
      ...(row.credential_id === null ? {} : { credentialId: row.credential_id }),
      performedByActorId: row.performed_by_actor_id,
      occurredAt: row.occurred_at,
    }));
  }
}
