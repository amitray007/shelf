import { createHash } from 'node:crypto';

import { ShelfCoreError, type LiveRepositories } from '@shelf/core';

import { readDocContent, withCommittedDocument } from '../content/doc.js';
import type { LiveContentAdapter } from '../content/registry.js';
import type { YjsEngine } from '../engines/yjs/index.js';
import { docEditSteps, planDocEdits } from './doc.js';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
}

export function createDocAdapter(options: {
  repositories: LiveRepositories;
  runAgentSession: YjsEngine['runAgentSession'];
  origin: string;
  loopbackUrl(): string;
}): LiveContentAdapter {
  const { repositories } = options;
  return {
    async read({ artifactId }, format) {
      if (format !== 'json' && format !== 'markdown')
        throw new ShelfCoreError('INVALID_REQUEST', 'Documents support json and markdown.', {
          retryable: false,
        });
      const content = await withCommittedDocument(repositories, artifactId, (document) =>
        readDocContent(document, format),
      );
      return { apiVersion: 'v1', artifactId, ...content };
    },
    async edit(context, request) {
      if (request.liveType !== 'doc' || request.idempotencyKey === undefined)
        throw new ShelfCoreError('INVALID_REQUEST', 'Document edits require an idempotency key.', {
          retryable: false,
        });

      const { artifactId, epoch } = context.settings;
      const { operations, status, idempotencyKey } = request;
      const requestHash = createHash('sha256')
        .update(JSON.stringify(canonical({ operations, status })))
        .digest('hex');
      const input = { artifactId, epoch, actorId: context.actorId, idempotencyKey, requestHash };
      const previous = await repositories.transaction(artifactId, (transaction) =>
        transaction.beginOperation({
          ...input,
          preparePlan: () =>
            withCommittedDocument(transaction, artifactId, (doc) => planDocEdits(doc, operations)),
        }),
      );
      if (
        previous.status === 'conflict' ||
        (previous.status === 'pending' && previous.plan === undefined)
      )
        throw new ShelfCoreError(
          'LIVE_EDIT_CONFLICT',
          'The target block changed during the edit.',
          {
            retryable: false,
            committedProgress: previous.committedProgress,
          },
        );
      const operation =
        previous.status === 'complete'
          ? previous
          : await options.runAgentSession({
              ...input,
              steps: docEditSteps(operations, previous.plan ?? []),
              name: await context.actorName(),
              status: status ?? '',
              origin: options.origin,
              loopbackUrl: options.loopbackUrl(),
              mintTicket: context.mintTicket,
              signal: context.signal,
            });
      return {
        apiVersion: 'v1',
        artifactId,
        epoch,
        committedSequence: operation.committedSequence ?? 0,
        committedProgress: operation.committedProgress,
      };
    },
  };
}
