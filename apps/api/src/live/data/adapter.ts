import type {
  LiveContentQuery,
  LiveContentResult,
  LiveEditRequest,
  LiveEditResult,
} from '@shelf/contracts';
import {
  type LiveEditOperation,
  type LiveRepositories,
  type LiveSettings,
  ShelfCoreError,
} from '@shelf/core';
import { readDataDashboard } from '@shelf/core/live/data';
import { replayYjsState } from '@shelf/core/live/yjs';
import { Doc } from 'yjs';

import type { YjsAgentSessionInput } from '../engines/yjs/agent.js';
import {
  hashDataValue,
  parseDataOperations,
  prepareDataPlan,
  runDataOperations,
} from './operations.js';
import { invalidSlot } from '../slots.js';

interface DataAdapterOptions {
  repositories: Pick<LiveRepositories, 'readState' | 'transaction'>;
  runAgentSession: Parameters<typeof runDataOperations>[0];
  origin: string;
  loopbackUrl(): string;
}

interface DataEditContext {
  settings: LiveSettings;
  actorId: string;
  signal: AbortSignal;
  actorName(): Promise<string>;
  mintTicket(): Promise<string>;
}

async function withDataDocument<T>(
  repository: Pick<LiveRepositories, 'readState'>,
  { artifactId, epoch }: LiveSettings,
  read: (document: Doc) => T | Promise<T>,
): Promise<T> {
  const stored = await repository.readState(artifactId);
  if (stored === undefined || stored.state.epoch !== epoch) {
    throw new ShelfCoreError('LIVE_EDIT_CONFLICT', 'The dashboard epoch changed.', {
      retryable: false,
    });
  }
  const document = new Doc();
  try {
    replayYjsState(document, stored);
    return await read(document);
  } finally {
    document.destroy();
  }
}

function dataEditResult(
  artifactId: string,
  epoch: number,
  result: LiveEditOperation,
): LiveEditResult {
  return {
    apiVersion: 'v1',
    artifactId,
    epoch,
    committedSequence:
      'committedSequence' in result && typeof result.committedSequence === 'number'
        ? result.committedSequence
        : 0,
    committedProgress: result.committedProgress,
  };
}

export function createDataAdapter(options: DataAdapterOptions) {
  return {
    async read(
      settings: LiveSettings,
      format: NonNullable<LiveContentQuery['format']>,
    ): Promise<LiveContentResult> {
      if (format !== 'json')
        throw invalidSlot('Dashboards support JSON content.', 'format', 'must be json');
      const content = await withDataDocument(options.repositories, settings, readDataDashboard);
      return { apiVersion: 'v1', artifactId: settings.artifactId, format, content };
    },
    async edit(context: DataEditContext, request: LiveEditRequest): Promise<LiveEditResult> {
      if (request.liveType !== 'data' || request.idempotencyKey === undefined) {
        throw invalidSlot(
          'Dashboard edits require an idempotency key.',
          'idempotencyKey',
          'must be supplied',
        );
      }
      const { artifactId, epoch } = context.settings;
      const { idempotencyKey, status = '' } = request;
      const operations = parseDataOperations(request.operations);
      const requestHash = hashDataValue({ operations, status });
      const key = { artifactId, epoch, actorId: context.actorId, idempotencyKey, requestHash };
      const previous = await options.repositories.transaction(artifactId, (repository) => {
        const preparation = {
          ...key,
          preparePlan: () =>
            withDataDocument(repository, context.settings, (document) =>
              prepareDataPlan(document, operations, artifactId, repository),
            ),
        };
        return repository.beginOperation(preparation);
      });
      if (previous.status === 'complete') return dataEditResult(artifactId, epoch, previous);
      if (
        previous.status === 'conflict' ||
        !('plan' in previous) ||
        !Array.isArray(previous.plan)
      ) {
        throw new ShelfCoreError(
          'LIVE_EDIT_CONFLICT',
          'A dashboard tile changed during the edit.',
          {
            retryable: false,
            committedProgress: previous.committedProgress,
          },
        );
      }
      const input: Omit<YjsAgentSessionInput, 'steps'> = {
        ...key,
        name: await context.actorName(),
        status,
        signal: context.signal,
        origin: options.origin,
        loopbackUrl: options.loopbackUrl(),
        mintTicket: context.mintTicket,
      };
      const result = await runDataOperations(
        options.runAgentSession,
        input,
        operations,
        previous.plan,
      );
      return dataEditResult(artifactId, epoch, result);
    },
  };
}
