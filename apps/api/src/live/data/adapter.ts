import { createHash } from 'node:crypto';

import type {
  LiveContentQuery,
  LiveContentResult,
  LiveEditRequest,
  LiveEditResult,
} from '@shelf/contracts';
import { type LiveRepositories, type LiveSettings, ShelfCoreError } from '@shelf/core';
import { readDataDashboard } from '@shelf/core/live/data';
import { replayYjsState } from '@shelf/core/live/yjs';
import { Doc } from 'yjs';

import type { YjsAgentSessionInput } from '../engines/yjs/agent.js';
import { runDataOperations } from './operations.js';
import { invalidSlot } from '../slots.js';

interface DataAdapterOptions {
  repositories: Pick<LiveRepositories, 'readState'>;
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

function sortedKeys(_key: string, value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : Number(a > b))));
}

export function createDataAdapter(options: DataAdapterOptions) {
  return {
    async read(
      { artifactId, epoch }: LiveSettings,
      format: NonNullable<LiveContentQuery['format']>,
    ): Promise<LiveContentResult> {
      if (format !== 'json')
        throw invalidSlot('Dashboards support JSON content.', 'format', 'must be json');
      const stored = await options.repositories.readState(artifactId);
      if (stored === undefined || stored.state.epoch !== epoch) {
        throw new ShelfCoreError('LIVE_EDIT_CONFLICT', 'The dashboard epoch changed.', {
          retryable: false,
        });
      }
      const document = new Doc();
      try {
        replayYjsState(document, stored);
        return { apiVersion: 'v1', artifactId, format, content: readDataDashboard(document) };
      } finally {
        document.destroy();
      }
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
      const { operations, idempotencyKey, status = '' } = request;
      const requestHash = createHash('sha256')
        .update(JSON.stringify({ operations, status }, sortedKeys))
        .digest('hex');
      const input: Omit<YjsAgentSessionInput, 'steps'> = {
        artifactId,
        epoch,
        actorId: context.actorId,
        idempotencyKey,
        requestHash,
        name: await context.actorName(),
        status,
        signal: context.signal,
        origin: options.origin,
        loopbackUrl: options.loopbackUrl(),
        mintTicket: context.mintTicket,
      };
      const result = await runDataOperations(options.runAgentSession, input, operations);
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
    },
  };
}
