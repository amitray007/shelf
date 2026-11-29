import { ErrorEnvelopeSchema, LiveArtifactParamsSchema } from '@shelf/contracts';
import { ArtifactNotFoundError, type LiveRepositories } from '@shelf/core';
import { type JSONContent, slideChartSlots } from '@shelf/core/live/slides';
import { slotFields } from '@shelf/core/live/data';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';

import type { ShelfAppDependencies } from '../../app.js';
import { readSlotRows } from '../data/routes.js';
import { readSlidesContent } from './content.js';
import type { SlideExportSlot } from './pptx.js';

const mediaType = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

interface MemberParams {
  id: string;
}

export function registerSlidesExportRoute(
  app: FastifyInstance,
  dependencies: Pick<ShelfAppDependencies, 'contentReader'>,
  repositories: () => LiveRepositories,
  authorize: (
    request: FastifyRequest<{ Params: MemberParams }>,
    reply: FastifyReply,
  ) => Promise<{ signal: AbortSignal }>,
) {
  app.get<{ Params: MemberParams }>(
    '/api/v1/live/artifacts/:id/export',
    {
      schema: {
        operationId: 'exportLiveSlidesV1',
        params: LiveArtifactParamsSchema,
        querystring: Type.Object({ format: Type.Literal('pptx') }),
        response: {
          200: { content: { [mediaType]: { schema: Type.String({ format: 'binary' }) } } },
          '4xx': ErrorEnvelopeSchema,
          '5xx': ErrorEnvelopeSchema,
        },
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
      },
    },
    async (request, reply) => {
      const { signal } = await authorize(request, reply);
      const artifactId = request.params.id;
      const input = await repositories().transaction(artifactId, async (repository) => {
        const state = await repository.getSettings(artifactId);
        if (state?.liveType !== 'slides') throw new ArtifactNotFoundError();
        const content = await readSlidesContent(repository, state, 'json');
        const deck = content.content as JSONContent;
        const slots = new Map<string, SlideExportSlot>();
        for (const slotName of new Set(slideChartSlots(deck.content ?? []))) {
          const key = { artifactId, slotName };
          const declaration = await repository.getSlot(key);
          if (!declaration) continue;
          const version = await repository.readSlotVersion(key);
          slots.set(slotName, {
            fields: slotFields(declaration.schema),
            rows: version ? await readSlotRows(version, dependencies, signal) : [],
          });
        }
        return { deck, slots };
      });
      const { exportPptx } = await import('./pptx.js');
      const bytes = await exportPptx(input.deck, input.slots, signal);
      return reply
        .header('Cache-Control', 'no-store')
        .header('Content-Disposition', 'attachment; filename="shelf-deck.pptx"')
        .type(mediaType)
        .send(bytes);
    },
  );
}
