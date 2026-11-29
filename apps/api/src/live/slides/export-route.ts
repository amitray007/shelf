import {
  ErrorEnvelopeSchema,
  LIVE_PROJECTION_BYTES,
  LiveArtifactParamsSchema,
} from '@shelf/contracts';
import {
  ArtifactNotFoundError,
  type LiveRepositories,
  type LiveSlotVersion,
  ShelfCoreError,
} from '@shelf/core';
import { type JSONContent, slideChartSlots } from '@shelf/core/live/slides';
import { slotFields } from '@shelf/core/live/data';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';

import type { ShelfAppDependencies } from '../../app.js';
import { readSlotRows, slotPayloadBytes } from '../slots.js';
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
  app.get<{ Params: MemberParams; Querystring: { format: 'pptx' | 'html' } }>(
    '/api/v1/live/artifacts/:id/export',
    {
      schema: {
        operationId: 'exportLiveSlidesV1',
        params: LiveArtifactParamsSchema,
        querystring: Type.Object({
          format: Type.Union([Type.Literal('pptx'), Type.Literal('html')]),
        }),
        response: {
          200: {
            content: {
              [mediaType]: { schema: Type.String({ format: 'binary' }) },
              'text/html': { schema: Type.String() },
            },
          },
          '4xx': ErrorEnvelopeSchema,
          '5xx': ErrorEnvelopeSchema,
        },
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
      },
    },
    async (request, reply) => {
      const { signal } = await authorize(request, reply);
      const artifactId = request.params.id;
      const captured = await repositories().withSlotRead(
        async (repository) => {
          const state = await repository.getSettings(artifactId);
          if (state?.liveType !== 'slides') throw new ArtifactNotFoundError();
          const content = await readSlidesContent(repository, state, 'json');
          const deck = content.content as JSONContent;
          const versions = new Map<
            string,
            { fields: ReadonlySet<string>; version: LiveSlotVersion | undefined }
          >();
          let bytes = 0;
          for (const slotName of new Set(slideChartSlots(deck.content ?? []))) {
            const key = { artifactId, slotName };
            const declaration = await repository.getSlot(key);
            if (!declaration) continue;
            const version = await repository.readSlotVersion(key);
            if (version !== undefined) bytes += slotPayloadBytes(version.payload);
            if (bytes > LIVE_PROJECTION_BYTES) {
              throw new ShelfCoreError(
                'LIVE_STATE_TOO_LARGE',
                'Slides export slot data exceeds 32 MiB.',
                {
                  retryable: false,
                },
              );
            }
            versions.set(slotName, { fields: slotFields(declaration.schema), version });
          }
          return { deck, versions };
        },
        async ({ deck, versions }) => {
          const slots = new Map<string, SlideExportSlot>();
          for (const [slotName, { fields, version }] of versions) {
            slots.set(slotName, {
              fields,
              rows: version ? await readSlotRows(version, dependencies, signal) : [],
            });
          }
          return { deck, slots };
        },
      );
      if (request.query.format === 'html') {
        const { exportSlidesHtml } = await import('./html.js');
        return reply
          .header('Cache-Control', 'no-store')
          .header('Content-Disposition', 'attachment; filename="shelf-deck.html"')
          .type('text/html; charset=utf-8')
          .send(exportSlidesHtml(captured.deck, captured.slots, signal));
      }
      const { exportPptx } = await import('./pptx.js');
      const bytes = await exportPptx(captured.deck, captured.slots, signal);
      return reply
        .header('Cache-Control', 'no-store')
        .header('Content-Disposition', 'attachment; filename="shelf-deck.pptx"')
        .type(mediaType)
        .send(bytes);
    },
  );
}
