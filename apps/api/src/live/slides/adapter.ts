import type { LiveContentQuery, LiveEditRequest } from '@shelf/contracts';
import { ShelfCoreError, type LiveRepositories, type LiveSettings } from '@shelf/core';
import { slideChartSlots, slideRecord } from '@shelf/core/live/slides';

import type { YjsAgentSessionInput } from '../engines/yjs/agent.js';
import { readSlidesContent } from './content.js';
import { runSlidesOperation } from './operations.js';

interface SlideEditContext {
  settings: LiveSettings;
  actorId: string;
  signal: AbortSignal;
  actorName(): Promise<string>;
  mintTicket(): Promise<string>;
}

export function createSlidesAdapter(options: {
  repositories: LiveRepositories;
  runAgentSession(input: YjsAgentSessionInput): Promise<import('@shelf/core').LiveEditOperation>;
  origin: string;
  loopbackUrl(): string;
}) {
  return {
    read(settings: LiveSettings, format: NonNullable<LiveContentQuery['format']>) {
      return readSlidesContent(options.repositories, settings, format);
    },
    async edit(context: SlideEditContext, request: LiveEditRequest) {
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
      const fields = new Map<string, Set<string>>();
      for (const slotName of slots) {
        const slot = await options.repositories.getSlot({ artifactId, slotName });
        if (slot)
          fields.set(slotName, new Set(Object.keys(slideRecord(slot.schema.properties) ?? {})));
      }
      const { committedProgress } = await runSlidesOperation(
        options.runAgentSession,
        {
          artifactId,
          epoch,
          actorId: context.actorId,
          idempotencyKey: request.idempotencyKey,
          name: await context.actorName(),
          status: request.status ?? 'Editing the deck',
          origin: options.origin,
          loopbackUrl: options.loopbackUrl(),
          mintTicket: context.mintTicket,
          signal: context.signal,
        },
        request.operations,
        (slot) => fields.get(slot),
      );
      const committed = await options.repositories.readState(artifactId);
      return {
        apiVersion: 'v1' as const,
        artifactId,
        epoch,
        committedProgress,
        committedSequence: committed?.state.epoch === epoch ? committed.state.committedSequence : 0,
      };
    },
  };
}
