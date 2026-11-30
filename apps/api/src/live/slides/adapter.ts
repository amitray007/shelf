import { ShelfCoreError, type LiveRepositories } from '@shelf/core';
import { slideChartSlots, slideRecord } from '@shelf/core/live/slides';

import { withCommittedDocument } from '../content/doc.js';
import type { LiveContentAdapter } from '../content/registry.js';
import type { YjsAgentSessionInput } from '../engines/yjs/agent.js';
import { readSlidesContent } from './content.js';
import { prepareSlidesOperations } from './operations.js';

export function createSlidesAdapter(options: {
  repositories: LiveRepositories;
  runAgentSession(input: YjsAgentSessionInput): Promise<import('@shelf/core').LiveEditOperation>;
  origin: string;
  loopbackUrl(): string;
}): LiveContentAdapter {
  return {
    read(settings, format) {
      return readSlidesContent(options.repositories, settings, format);
    },
    async edit(context, request) {
      if (request.liveType !== 'slides' || request.idempotencyKey === undefined)
        throw new ShelfCoreError('INVALID_REQUEST', 'Slide edits require an idempotency key.', {
          retryable: false,
        });
      const { artifactId, epoch } = context.settings;
      const slots = new Set(
        request.operations.flatMap((operation) => {
          const content = 'slide' in operation ? operation.slide.content : undefined;
          return Array.isArray(content) ? slideChartSlots(content) : [];
        }),
      );
      const operations = prepareSlidesOperations(request.operations, request.status);
      const input = {
        artifactId,
        epoch,
        actorId: context.actorId,
        idempotencyKey: request.idempotencyKey,
        requestHash: operations.requestHash,
      };
      const previous = await options.repositories.transaction(artifactId, (transaction) =>
        transaction.beginOperation({
          ...input,
          async preparePlan() {
            const fields = new Map<string, Set<string>>();
            for (const slotName of slots) {
              const slot = await transaction.getSlot({ artifactId, slotName });
              if (slot)
                fields.set(
                  slotName,
                  new Set(Object.keys(slideRecord(slot.schema.properties) ?? {})),
                );
            }
            return withCommittedDocument(transaction, artifactId, (document) =>
              operations.plan(document, (slot) => fields.get(slot)),
            );
          },
        }),
      );
      if (previous.status === 'conflict' || (previous.status === 'pending' && !previous.plan))
        throw new ShelfCoreError(
          'LIVE_EDIT_CONFLICT',
          'The target slide changed during the edit.',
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
              steps: operations.steps(previous.plan ?? []),
              name: await context.actorName(),
              status: request.status ?? 'Editing the deck',
              origin: options.origin,
              loopbackUrl: options.loopbackUrl(),
              mintTicket: context.mintTicket,
              signal: context.signal,
            });
      return {
        apiVersion: 'v1' as const,
        artifactId,
        epoch,
        committedProgress: operation.committedProgress,
        committedSequence: operation.committedSequence ?? 0,
      };
    },
  };
}
