import { createHash } from 'node:crypto';
import {
  AuthorizationDeniedError,
  createOpaqueId,
  initialArtifactNameFromFileName,
  type LiveInitialSeal,
  type LivePreparedImport,
  type LiveRepositories,
  type LiveSettings,
  ShelfCoreError,
} from '@shelf/core';
import { sql } from 'kysely';

import type { ShelfPostgresDatabase } from '../database.js';
import { autoTrashDelay } from '../retention-deadline.js';
import { createPostgresLiveRepositories } from './repositories.js';

type CreateInput = Pick<
  Parameters<LiveInitialSeal['sealInitial']>[0],
  'workspaceId' | 'liveType' | 'title' | 'description'
> & {
  slots?: Omit<Parameters<LiveRepositories['declareSlot']>[0], 'artifactId'>[];
  importContent?: { format: string; content: string };
  idempotencyKey?: string;
};

function createFingerprint(input: CreateInput): string {
  const { idempotencyKey: _key, ...body } = input;
  const hash = createHash('sha256')
    .update(
      JSON.stringify(body, (_property, value: unknown) =>
        typeof value === 'object' && value !== null && !Array.isArray(value)
          ? Object.fromEntries(
              Object.entries(value).sort(([a], [b]) => (a < b ? -1 : Number(a > b))),
            )
          : value,
      ),
    )
    .digest('hex');
  return `publish-request/v1:sha256:${hash}`;
}

function liveCreateNamespace(
  actor: { installationId: string; actorId: string },
  input: CreateInput,
) {
  return {
    installation_id: actor.installationId,
    workspace_id: input.workspaceId,
    actor_id: actor.actorId,
    operation: 'live.create',
    client_key: input.idempotencyKey ?? '',
  };
}

async function claimCreate(
  transaction: ShelfPostgresDatabase,
  namespace: ReturnType<typeof liveCreateNamespace>,
  input: CreateInput,
): Promise<LiveSettings | undefined> {
  const fingerprint = createFingerprint(input);
  // The foreign key is deferred until the initial seal supplies the actual revision ID.
  const claimed = await transaction
    .insertInto('shelf_idempotency')
    .values({
      ...namespace,
      fingerprint,
      revision_id: createOpaqueId('rev'),
      created_at: sql`transaction_timestamp()`,
    })
    .onConflict((conflict) =>
      conflict
        .columns(['installation_id', 'workspace_id', 'actor_id', 'operation', 'client_key'])
        .doNothing(),
    )
    .returning('revision_id')
    .executeTakeFirst();
  if (claimed !== undefined) return undefined;

  const existing = await findCreate(transaction, namespace, input);
  if (existing === undefined) throw new Error('The live create claim has no revision.');
  return existing;
}

async function findCreate(
  database: ShelfPostgresDatabase,
  namespace: ReturnType<typeof liveCreateNamespace>,
  input: CreateInput,
): Promise<LiveSettings | undefined> {
  const existing = await database
    .selectFrom('shelf_idempotency')
    .innerJoin('shelf_revisions', 'shelf_revisions.revision_id', 'shelf_idempotency.revision_id')
    .innerJoin('shelf_workspaces', (join) =>
      join
        .onRef('shelf_workspaces.installation_id', '=', 'shelf_idempotency.installation_id')
        .onRef('shelf_workspaces.workspace_id', '=', 'shelf_idempotency.workspace_id'),
    )
    .select(['shelf_idempotency.fingerprint', 'shelf_revisions.artifact_id'])
    .where('shelf_workspaces.deleted_at', 'is', null)
    .where((predicate) =>
      predicate.and({
        'shelf_idempotency.installation_id': namespace.installation_id,
        'shelf_idempotency.workspace_id': namespace.workspace_id,
        'shelf_idempotency.actor_id': namespace.actor_id,
        'shelf_idempotency.operation': namespace.operation,
        'shelf_idempotency.client_key': namespace.client_key,
      }),
    )
    .executeTakeFirst();
  if (existing === undefined) return undefined;
  if (existing.fingerprint !== createFingerprint(input))
    throw new ShelfCoreError(
      'IDEMPOTENCY_CONFLICT',
      'The key was already used for another live create request.',
      {
        retryable: false,
      },
    );
  return {
    artifactId: existing.artifact_id,
    liveType: input.liveType,
    editMode: 'open',
    engineVersion: 'v1',
    epoch: 1,
  };
}

export function createPostgresLiveArtifacts(
  database: ShelfPostgresDatabase,
  initialSeal?: (transaction: ShelfPostgresDatabase) => LiveInitialSeal,
  initialState: (liveType: CreateInput['liveType']) => Uint8Array = () => new Uint8Array(),
) {
  return {
    repositories: createPostgresLiveRepositories(database),
    async create(
      input: CreateInput,
      actor: { installationId: string; actorId: string },
      importedState?: Uint8Array,
      prepareImport?: () => Promise<LivePreparedImport | undefined>,
    ) {
      if (initialSeal === undefined) {
        throw new ShelfCoreError(
          'SERVICE_UNAVAILABLE',
          'The initial live revision service is unavailable.',
          { retryable: true },
        );
      }
      const { workspaceId, title, description, liveType, slots = [] } = input;
      const { installationId, actorId } = actor;
      const artifactId = createOpaqueId('art');
      const namespace =
        input.idempotencyKey === undefined ? undefined : liveCreateNamespace(actor, input);

      // Imports must resolve source revisions before borrowing the write connection.
      if (prepareImport !== undefined && namespace !== undefined) {
        const existing = await findCreate(database, namespace, input);
        if (existing !== undefined) return existing;
      }
      const prepared = await prepareImport?.();
      const retained = new Set<string>();
      const created = await database
        .transaction()
        .execute(async (transaction) => {
          const workspace = await transaction
            .selectFrom('shelf_workspaces')
            .select('workspace_id')
            .where('installation_id', '=', installationId)
            .where('workspace_id', '=', workspaceId)
            .where('deleted_at', 'is', null)
            .forShare()
            .executeTakeFirst();
          if (workspace === undefined) throw new AuthorizationDeniedError();

          if (namespace !== undefined) {
            const existing = await claimCreate(transaction, namespace, input);
            if (existing !== undefined) return existing;
          }

          await sql`
          insert into shelf_artifacts (artifact_id, installation_id, workspace_id, name, kind, auto_trash_at)
          values (${artifactId}, ${installationId}, ${workspaceId},
            ${initialArtifactNameFromFileName(title)}, 'live', transaction_timestamp() + ${autoTrashDelay(sql`'live'`)})
        `.execute(transaction);

          const repositories = createPostgresLiveRepositories(transaction);
          const state = await repositories.initialize({
            artifactId,
            liveType,
            editMode: 'open',
            engineVersion: 'v1',
            state: prepared?.state ?? importedState ?? initialState(liveType),
          });
          if (prepared !== undefined) {
            const stored = await prepared.register(repositories, state);
            for (const contentId of stored) retained.add(contentId);
          }
          for (const slot of slots) await repositories.declareSlot({ ...slot, artifactId });
          const { revisionId } = await initialSeal(transaction).sealInitial({
            artifactId,
            workspaceId,
            liveType,
            actorId,
            title,
            description,
          });
          const revision = await transaction
            .selectFrom('shelf_revisions')
            .select('revision_id')
            .where('artifact_id', '=', artifactId)
            .where('revision_id', '=', revisionId)
            .executeTakeFirst();
          if (revision === undefined)
            throw new Error('The initial live revision was not committed.');
          if (namespace !== undefined)
            await transaction
              .updateTable('shelf_idempotency')
              .set({ revision_id: revisionId })
              .where((predicate) => predicate.and(namespace))
              .executeTakeFirstOrThrow();
          await transaction
            .updateTable('shelf_artifacts')
            .set({ latest_revision_id: revisionId })
            .where('artifact_id', '=', artifactId)
            .execute();
          return state;
        })
        .catch(async (error: unknown) => {
          if (prepared !== undefined)
            await (retained.size === 0
              ? prepared.discard(retained)
              : prepared.discardAfterFailure(createPostgresLiveRepositories(database), artifactId));
          throw error;
        });
      await prepared?.discard(retained);
      return created;
    },
  };
}
