import {
  ErrorEnvelopeSchema,
  LIVE_PROJECTION_BYTES,
  LiveArtifactParamsSchema,
  type LiveBinaryExportFormat,
  LiveBinaryExportFormatSchema,
  type LiveSlotRow,
} from '@shelf/contracts';
import {
  ArtifactNotFoundError,
  type LiveRepositories,
  type LiveSlotReadRepositories,
  type LiveSlotVersion,
  ShelfCoreError,
} from '@shelf/core';
import { slotFields } from '@shelf/core/live/data';
import { type JSONContent, slideChartSlots } from '@shelf/core/live/slides';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';

import type { ShelfAppDependencies } from '../app.js';
import { readDocContent, withCommittedDocument } from './content/doc.js';
import { liveSlotCaptureLimiter } from './slot-captures.js';
import { captureSlotRows, invalidSlot, parseSlotRows, slotPayloadBytes } from './slots.js';
import type { SlideExportSlot } from './slides/chart-render.js';
import { readSlidesContent } from './slides/content.js';

const mediaTypes = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  html: 'text/html',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const MAX_CONCURRENT_EXPORTS = 2;

interface MemberParams {
  id: string;
}

interface ExportSlotVersion {
  fields: ReadonlySet<string>;
  version: LiveSlotVersion | undefined;
  byteCount: number;
}

async function selectExport(
  repository: LiveSlotReadRepositories,
  artifactId: string,
  format: LiveBinaryExportFormat,
  signal: AbortSignal,
) {
  const docx = format === 'docx';
  const settings = await repository.getSettings(artifactId);
  if (settings?.liveType !== (docx ? 'doc' : 'slides')) throw new ArtifactNotFoundError();
  const { content } = docx
    ? await withCommittedDocument(repository, artifactId, (doc) => readDocContent(doc, 'json'))
    : await readSlidesContent(repository, settings, 'json');
  const document = content as JSONContent;
  const versions = new Map<string, ExportSlotVersion>();
  let bytes = 0;
  for (const slotName of new Set(slideChartSlots(document.content ?? []))) {
    signal.throwIfAborted();
    const key = { artifactId, slotName };
    const declaration = await repository.getSlot(key);
    if (!declaration) {
      if (docx) throw invalidSlot('The slot has not been declared.', 'slot', 'is unknown');
      continue;
    }
    const version = await repository.readSlotVersion(key);
    const byteCount = version === undefined ? 2 : slotPayloadBytes(version.payload);
    bytes += docx || version !== undefined ? byteCount : 0;
    if (bytes > LIVE_PROJECTION_BYTES) {
      const label = docx ? 'DOCX' : 'Slides';
      throw new ShelfCoreError(
        'LIVE_STATE_TOO_LARGE',
        `${label} export slot data exceeds 32 MiB.`,
        {
          retryable: false,
        },
      );
    }
    versions.set(slotName, { fields: slotFields(declaration.schema), version, byteCount });
  }
  return { document, versions };
}

async function captureExport(
  repositories: LiveRepositories,
  dependencies: Pick<ShelfAppDependencies, 'contentReader'>,
  artifactId: string,
  format: LiveBinaryExportFormat,
  signal: AbortSignal,
) {
  const captured = await repositories.withSlotRead(
    (repository) => selectExport(repository, artifactId, format, signal),
    async ({ document, versions }) => {
      const slots = new Map<
        string,
        Omit<SlideExportSlot, 'rows'> & { rows: LiveSlotRow[] | Buffer }
      >();
      for (const [name, { fields, version, byteCount }] of versions) {
        signal.throwIfAborted();
        const rows =
          version === undefined
            ? []
            : await captureSlotRows(version, dependencies.contentReader, signal);
        slots.set(name, { fields, rows, byteCount });
      }
      return { document, slots };
    },
  );
  const slots = new Map<string, SlideExportSlot>();
  for (const [name, slot] of captured.slots) {
    signal.throwIfAborted();
    slots.set(name, { ...slot, rows: parseSlotRows(slot.rows) });
  }
  return { document: captured.document, slots };
}

async function renderExport(
  format: LiveBinaryExportFormat,
  { document, slots }: Awaited<ReturnType<typeof captureExport>>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (format === 'docx') {
    const { exportDocx } = await import('./docs/docx.js');
    const rows = new Map<string, readonly LiveSlotRow[]>();
    for (const [name, slot] of slots) rows.set(name, slot.rows);
    return exportDocx(document, rows);
  }
  const { renderSlideCharts } = await import('./slides/chart-render.js');
  const images = await renderSlideCharts(document, slots, signal);
  if (format === 'html') {
    const { exportSlidesHtml } = await import('./slides/html.js');
    return exportSlidesHtml(document, images, signal);
  }
  const { exportPptx } = await import('./slides/pptx.js');
  return exportPptx(document, images, signal);
}

export function registerLiveExportRoute(
  app: FastifyInstance,
  dependencies: Pick<ShelfAppDependencies, 'contentReader'>,
  repositories: () => LiveRepositories,
  authorize: (
    request: FastifyRequest<{ Params: MemberParams }>,
    reply: FastifyReply,
  ) => Promise<{ signal: AbortSignal }>,
) {
  const captureSlots = liveSlotCaptureLimiter(app);
  let activeExports = 0;
  function reserveExport(reply: FastifyReply) {
    if (activeExports >= MAX_CONCURRENT_EXPORTS) {
      throw new ShelfCoreError('SERVICE_UNAVAILABLE', 'Live exports are busy. Retry shortly.', {
        retryable: true,
      });
    }
    activeExports++;
    // A disconnect can end the response before the worker has stopped.
    let remaining = 2;
    const release = () => {
      if (--remaining === 0) activeExports--;
    };
    const responseDone = () => {
      reply.raw.off('finish', responseDone);
      reply.raw.off('close', responseDone);
      release();
    };
    reply.raw.once('finish', responseDone);
    reply.raw.once('close', responseDone);
    return release;
  }

  app.get<{ Params: MemberParams; Querystring: { format: LiveBinaryExportFormat } }>(
    '/api/v1/live/artifacts/:id/export',
    {
      schema: {
        operationId: 'exportLiveSlidesV1',
        params: LiveArtifactParamsSchema,
        querystring: Type.Object({ format: LiveBinaryExportFormatSchema }),
        response: {
          200: {
            content: {
              [mediaTypes.docx]: { schema: Type.String({ format: 'binary' }) },
              [mediaTypes.html]: { schema: Type.String() },
              [mediaTypes.pptx]: { schema: Type.String({ format: 'binary' }) },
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
      signal.throwIfAborted();
      if (reply.raw.closed || reply.raw.destroyed || reply.raw.writableEnded) {
        throw new DOMException('Client disconnected.', 'AbortError');
      }
      const release = reserveExport(reply);
      try {
        const { format } = request.query;
        const captured = await captureSlots(() =>
          captureExport(repositories(), dependencies, request.params.id, format, signal),
        );
        const body = await renderExport(format, captured, signal);
        const name = format === 'docx' ? 'document' : 'deck';
        signal.throwIfAborted();
        return reply
          .header('Cache-Control', 'no-store')
          .header('Content-Disposition', `attachment; filename="shelf-${name}.${format}"`)
          .type(format === 'html' ? 'text/html; charset=utf-8' : mediaTypes[format])
          .send(body);
      } finally {
        release();
      }
    },
  );
}
