import {
  ErrorEnvelopeSchema,
  LIVE_PROJECTION_BYTES,
  LIVE_SNAPSHOT_FILES,
  LiveArtifactParamsSchema,
  type LiveBinaryExportFormat,
  LiveBinaryExportFormatSchema,
  type LiveSlotRow,
  OpaqueRevisionIdSchema,
} from '@shelf/contracts';
import {
  ArtifactNotFoundError,
  type LiveRepositories,
  type LiveSlotReadRepositories,
  type LiveSlotVersion,
  type StoredFolderFileEntry,
  ShelfCoreError,
} from '@shelf/core';
import { slotFields } from '@shelf/core/live/data';
import { liveAssetName } from '@shelf/core/live/doc';
import { type JSONContent, slideChartSlots } from '@shelf/core/live/slides';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from 'typebox';

import type { ShelfAppDependencies } from '../app.js';
import { readDocContent, withCommittedDocument } from './content/doc.js';
import { projectOwnedImages } from './content/images.js';
import { projectRichText } from './content/rich-text.js';
import {
  collectExportImages,
  LIVE_EXPORT_IMAGE_BYTES,
  type ResolveExportImage,
} from './export-images.js';
import { liveSlotCaptureLimiter } from './slot-captures.js';
import { destroyStalledResponse } from './stalled-writes.js';
import {
  captureSlotRows,
  invalidSlot,
  parseSlotRows,
  readLiveBytes,
  readLiveJson,
  slotPayloadBytes,
} from './slots.js';
import type { SlideExportSlot } from './slides/chart-render.js';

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

interface ExportContent {
  document: JSONContent;
  slots: Map<string, SlideExportSlot>;
  assets?: ReadonlyMap<string, StoredFolderFileEntry | undefined>;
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
  const { document, assets } = await withCommittedDocument(repository, artifactId, (doc) => {
    const content = docx
      ? (readDocContent(doc, 'json').content as JSONContent)
      : projectRichText(doc, 'slides');
    const files = new Map(
      projectOwnedImages(doc, content, artifactId).map((path) => [path, undefined]),
    );
    return { document: content, assets: files };
  });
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
    if (bytes > LIVE_PROJECTION_BYTES) throw slotDataTooLarge(docx);
    versions.set(slotName, { fields: slotFields(declaration.schema), version, byteCount });
  }
  return { document, assets, versions };
}

async function captureExport(
  repositories: LiveRepositories,
  dependencies: Pick<ShelfAppDependencies, 'contentReader'>,
  artifactId: string,
  format: LiveBinaryExportFormat,
  signal: AbortSignal,
): Promise<ExportContent> {
  const captured = await repositories.withSlotRead(
    (repository) => selectExport(repository, artifactId, format, signal),
    async ({ document, assets, versions }) => {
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
      return { document, assets, slots };
    },
  );
  const slots = new Map<string, SlideExportSlot>();
  for (const [name, slot] of captured.slots) {
    signal.throwIfAborted();
    slots.set(name, { ...slot, rows: parseSlotRows(slot.rows) });
  }
  return { document: captured.document, assets: captured.assets, slots };
}

async function captureSealedExport(
  repository: LiveRepositories,
  { contentReader }: Pick<ShelfAppDependencies, 'contentReader'>,
  artifactId: string,
  revisionId: string,
  format: LiveBinaryExportFormat,
  signal: AbortSignal,
): Promise<ExportContent> {
  const settings = await repository.getSettings(artifactId);
  if (settings?.liveType !== (format === 'docx' ? 'doc' : 'slides'))
    throw new ArtifactNotFoundError();
  const snapshot = await repository.readLiveSnapshot(artifactId, revisionId);
  const files = new Map(snapshot?.entries.map((entry) => [entry.path, entry]));
  const assets = new Map(
    [...files].flatMap(([path, file]) =>
      path.startsWith('assets/') && file.kind === 'file' ? [[path, file] as const] : [],
    ),
  );
  const content = files.get(LIVE_SNAPSHOT_FILES.content);
  const index = files.get(LIVE_SNAPSHOT_FILES.slots);
  if (content?.kind !== 'file' || index?.kind !== 'file') throw new ArtifactNotFoundError();
  const document = await readLiveJson<JSONContent>(contentReader, content.content, signal);
  const referenced = new Set(slideChartSlots(document.content ?? []));
  const slots = new Map<string, SlideExportSlot>();
  const entries = await readLiveJson<{ slotName: string; path: string }[]>(
    contentReader,
    index.content,
    signal,
  );
  let bytes = 0;
  for (const { slotName, path } of entries) {
    if (!referenced.has(slotName)) continue;
    const file = files.get(path);
    if (!path.startsWith('slots/') || file?.kind !== 'file') throw new ArtifactNotFoundError();
    const { byteCount } = file.content;
    bytes += byteCount;
    if (bytes > LIVE_PROJECTION_BYTES) throw slotDataTooLarge(format === 'docx');
    const rows = parseSlotRows(await readLiveBytes(contentReader, file.content, signal));
    // Slot declarations can change after sealing. The chart spec and rows are immutable.
    slots.set(slotName, { rows, byteCount });
  }
  return { document, slots, assets };
}

function slotDataTooLarge(docx: boolean) {
  const label = docx ? 'DOCX' : 'Slides';
  return new ShelfCoreError('LIVE_STATE_TOO_LARGE', `${label} export slot data exceeds 32 MiB.`, {
    retryable: false,
  });
}

async function renderExport(
  format: LiveBinaryExportFormat,
  { document, slots }: ExportContent,
  signal: AbortSignal,
  resolveImage?: ResolveExportImage,
) {
  signal.throwIfAborted();
  const imageOptions = { signal, ...(resolveImage === undefined ? {} : { resolveImage }) };
  if (format === 'docx') {
    const { exportDocx } = await import('./docs/docx.js');
    const rows = new Map<string, readonly LiveSlotRow[]>();
    for (const [name, slot] of slots) rows.set(name, slot.rows);
    const photos = await collectExportImages(document, {
      ...imageOptions,
      docx: true,
      bytes: LIVE_EXPORT_IMAGE_BYTES,
    });
    return exportDocx(document, rows, photos);
  }
  const { renderSlideCharts } = await import('./slides/chart-render.js');
  const images = await renderSlideCharts(document, slots, signal);
  if (format === 'html') {
    const { exportSlidesHtml } = await import('./slides/html.js');
    const chartBytes = [...images.values()].reduce((total, { data }) => total + data.byteLength, 0);
    const photos = await collectExportImages(document, {
      ...imageOptions,
      docx: false,
      bytes: LIVE_EXPORT_IMAGE_BYTES - chartBytes,
    });
    return exportSlidesHtml(document, images, photos, signal);
  }
  const { exportPptx } = await import('./slides/pptx.js');
  return exportPptx(document, images, signal);
}

interface LiveExportRequest {
  artifactId: string;
  format: LiveBinaryExportFormat;
  revisionId?: string | undefined;
  signal: AbortSignal;
  resolveImage?: ResolveExportImage | undefined;
  share?: boolean;
}

const exporters = new WeakMap<FastifyInstance, ReturnType<typeof createExportSender>>();

export function liveExportSender(app: FastifyInstance) {
  const sender = exporters.get(app) ?? createExportSender(app);
  exporters.set(app, sender);
  return sender;
}

function createExportSender(app: FastifyInstance) {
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
    destroyStalledResponse(reply);
    return release;
  }

  return async (
    reply: FastifyReply,
    repository: LiveRepositories,
    dependencies: Pick<ShelfAppDependencies, 'contentReader'>,
    { artifactId, format, revisionId, signal, resolveImage, share }: LiveExportRequest,
  ) => {
    signal.throwIfAborted();
    if (reply.raw.closed || reply.raw.destroyed || reply.raw.writableEnded)
      throw new DOMException('Client disconnected.', 'AbortError');
    const release = reserveExport(reply);
    try {
      const captured = await captureSlots(() =>
        revisionId === undefined
          ? captureExport(repository, dependencies, artifactId, format, signal)
          : captureSealedExport(repository, dependencies, artifactId, revisionId, format, signal),
      );
      const ownedImage: ResolveExportImage = async (src) => {
        const name = liveAssetName(artifactId, src);
        if (name === undefined) return undefined;
        const path = `assets/${name}`;
        if (!captured.assets?.has(path)) return undefined;
        const file =
          captured.assets.get(path) ?? (await repository.readLiveAsset(artifactId, path));
        if (file === undefined) return undefined;
        return {
          byteCount: file.content.byteCount,
          mediaType: file.mediaType,
          read: () => dependencies.contentReader.read(file.content, { signal }),
        };
      };
      const body = await renderExport(
        format,
        captured,
        signal,
        share === true ? ownedImage : resolveImage,
      );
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
  };
}

export function registerLiveExportRoute(
  app: FastifyInstance,
  dependencies: Pick<ShelfAppDependencies, 'contentReader'>,
  repositories: () => LiveRepositories,
  authorize: (
    request: FastifyRequest<{ Params: MemberParams }>,
    reply: FastifyReply,
  ) => Promise<{ signal: AbortSignal; resolveImage?: ResolveExportImage }>,
) {
  const send = liveExportSender(app);

  app.get<{
    Params: MemberParams;
    Querystring: { format: LiveBinaryExportFormat; revisionId?: string };
  }>(
    '/api/v1/live/artifacts/:id/export',
    {
      schema: {
        operationId: 'exportLiveArtifactV1',
        params: LiveArtifactParamsSchema,
        querystring: Type.Object({
          format: LiveBinaryExportFormatSchema,
          revisionId: Type.Optional(OpaqueRevisionIdSchema),
        }),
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
      const { signal, resolveImage } = await authorize(request, reply);
      return send(reply, repositories(), dependencies, {
        artifactId: request.params.id,
        ...request.query,
        signal,
        resolveImage,
      });
    },
  );
}
