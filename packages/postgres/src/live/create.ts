import {
  AuthorizationDeniedError,
  createOpaqueId,
  initialArtifactNameFromFileName,
  type LiveInitialSeal,
  type LiveRepositories,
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
};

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

      return database.transaction().execute(async (transaction) => {
        const workspace = await transaction
          .selectFrom('shelf_workspaces')
          .select('workspace_id')
          .where('installation_id', '=', installationId)
          .where('workspace_id', '=', workspaceId)
          .where('deleted_at', 'is', null)
          .forShare()
          .executeTakeFirst();
        if (workspace === undefined) throw new AuthorizationDeniedError();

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
          state: importedState ?? initialState(liveType),
        });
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
        if (revision === undefined) throw new Error('The initial live revision was not committed.');
        await transaction
          .updateTable('shelf_artifacts')
          .set({ latest_revision_id: revisionId })
          .where('artifact_id', '=', artifactId)
          .execute();
        return state;
      });
    },
  };
}
