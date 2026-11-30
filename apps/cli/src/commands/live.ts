import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { extname, resolve } from 'node:path';
import {
  LIVE_CONTENT_RESPONSE_BYTES,
  LIVE_LIMITS,
  LIVE_XLSX_IMPORT_BYTES,
  LiveBinaryExportFormatSchema,
  LiveCheckpointResultSchema,
  LiveContentResultSchema,
  LiveEditRequestSchema,
  LiveEditResultSchema,
  LiveCreateRequestSchema,
  LiveCreateResultSchema,
  LiveTypeSchema,
  LiveContentQuerySchema,
  type LiveCreateRequest,
  type LiveContentQuery,
  type LiveEditMode,
  LiveEditModeResultSchema,
  LiveRestoreRequestSchema,
  LiveRestoreResultSchema,
  LiveSlotNameSchema,
  LiveSlotPushRequestSchema,
  LiveSlotPushResultSchema,
  LiveSlotRowSchema,
  LiveSlotSetRequestSchema,
  LiveSlotSetResultSchema,
  LiveSlotStaleAfterSchema,
  OpaqueArtifactIdSchema,
} from '@shelf/contracts';
import type { Command } from 'commander';
import { Type } from 'typebox';
import { Value } from 'typebox/value';

import { downloadToPath } from '../download.js';
import { downloadLiveExport, requestLiveArtifact } from '../client.js';
import {
  type RemoteContext,
  type RemoteContextOptions,
  resolveRemoteContext,
  resolveWorkspaceContext,
} from '../context.js';
import { openPublishOperation } from '../operation-journal.js';
import { CliFailure, failure, usageFailure } from '../output.js';
import type { CliRuntime } from '../runtime.js';

interface ArtifactOptions extends RemoteContextOptions {
  artifact: string;
}

interface SlotOptions extends ArtifactOptions {
  slot: string;
}

function withContext(command: Command): Command {
  return command
    .option('--profile <name>', 'use a configured profile')
    .option('--url <url>', 'installation origin')
    .option('--allow-insecure-loopback', 'allow HTTP only for loopback development');
}

function withArtifact(command: Command): Command {
  return withContext(command).requiredOption('--artifact <id>', 'live artifact ID');
}

function artifactPath(value: string): string {
  if (!Value.Check(OpaqueArtifactIdSchema, value))
    throw usageFailure('The artifact ID is invalid.');
  return `/${value}`;
}

function slotPath(options: SlotOptions): string {
  if (!Value.Check(LiveSlotNameSchema, options.slot))
    throw usageFailure('The slot name is invalid.');
  return `${artifactPath(options.artifact)}/slots/${options.slot}`;
}

function parseStaleAfter(value: string): number | null {
  if (value === 'never') return null;
  const match = /^(\d+)(s|m|h|hr|d)?$/u.exec(value);
  const unit = match?.[2];
  const multiplier =
    unit === 'd' ? 86_400 : unit === 'm' ? 60 : unit === 'h' || unit === 'hr' ? 3_600 : 1;
  const seconds = Number(match?.[1]) * multiplier;
  if (!Value.Check(LiveSlotStaleAfterSchema, seconds))
    throw usageFailure(
      'Use a stale threshold from 1m to 90d, in seconds or as a duration, or use never.',
    );
  return seconds;
}

async function readJson(path: string): Promise<unknown> {
  try {
    const blob = await openAsBlob(path);
    if (blob.size <= LIVE_LIMITS.stateBytes) return JSON.parse(await blob.text()) as unknown;
  } catch {
    throw usageFailure('The input must be a readable JSON file.');
  }
  throw usageFailure('The input file exceeds 10 MiB.');
}

async function setEditMode(options: ArtifactOptions, editMode: LiveEditMode, runtime: CliRuntime) {
  const path = `${artifactPath(options.artifact)}/edit-mode`;
  const context = await resolveRemoteContext(options, runtime);
  return requestLiveArtifact(
    context,
    { path, method: 'POST', body: { editMode } },
    LiveEditModeResultSchema,
    runtime.fetch,
  );
}

const liveTypes = LiveTypeSchema.anyOf.map(({ const: value }) => value).join(', ');
export const LiveReadFormatSchema = Type.Required(LiveContentQuerySchema).properties.format;
const readFormats = LiveReadFormatSchema.anyOf.map(({ const: value }) => value).join(', ');

export const LiveExportFormatSchema = Type.Union([
  Type.Literal('markdown'),
  ...LiveBinaryExportFormatSchema.anyOf,
  Type.Literal('csv'),
  Type.Literal('xlsx'),
  Type.Literal('tldr'),
]);

type ExportFormat = (typeof LiveExportFormatSchema.anyOf)[number]['const'];

const exportFormats = LiveExportFormatSchema.anyOf.map(({ const: value }) => value).join(', ');

const exportMediaTypes = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  markdown: 'text/markdown',
  tldr: 'application/json',
} as const;

// The default 100 MiB board asset budget expands by a third when encoded, plus board state.
const MAX_TLDR_BYTES = 160 * 1024 * 1024;

export function readLive(
  context: RemoteContext,
  id: string,
  format: NonNullable<LiveContentQuery['format']>,
  fetch: CliRuntime['fetch'],
) {
  return requestLiveArtifact(
    context,
    {
      path: `${artifactPath(id)}/content?format=${format}`,
      method: 'GET',
      maxResponseBytes: format === 'tldr' ? MAX_TLDR_BYTES : LIVE_CONTENT_RESPONSE_BYTES[format],
    },
    LiveContentResultSchema,
    fetch,
  );
}

const MAX_LIVE_EXPORT_BYTES = 64 * 1024 * 1024;

export function exportLive(
  context: RemoteContext,
  options: { artifactId: string; format: ExportFormat; output: string; overwrite?: boolean },
  fetch: CliRuntime['fetch'],
) {
  const { artifactId: id, format, output, overwrite } = options;
  artifactPath(id);
  return downloadToPath(
    {
      outputPath: output,
      ...(overwrite === undefined ? {} : { overwrite }),
      failureMessage: 'Could not write the live export.',
      maxBytes: format === 'tldr' ? MAX_TLDR_BYTES : MAX_LIVE_EXPORT_BYTES,
    },
    async () => {
      if (format === 'pptx' || format === 'html' || format === 'docx')
        return downloadLiveExport(context, id, format, fetch);

      const result = await readLive(context, id, format, fetch);
      if (result.format !== format)
        throw failure('INTERNAL_ERROR', 'Shelf returned a different document format.');
      const bytes =
        result.format === 'tldr'
          ? Buffer.from(JSON.stringify(result.content))
          : Buffer.from(result.content, result.format === 'xlsx' ? 'base64' : 'utf8');
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        mediaType: exportMediaTypes[format],
        byteCount: bytes.byteLength,
        entityTag: null,
      };
    },
  );
}

async function readImport(
  path: string,
  type: string,
): Promise<NonNullable<LiveCreateRequest['importContent']>> {
  const extension = extname(path).toLowerCase();
  const markdown =
    (type === 'doc' || type === 'slides') && (extension === '.md' || extension === '.markdown');
  const sheet = type === 'sheet' && (extension === '.csv' || extension === '.xlsx');
  if (!markdown && !sheet)
    throw usageFailure('Use --from with Markdown for doc or slides, or CSV or XLSX for sheet.');
  const maxBytes = extension === '.xlsx' ? LIVE_XLSX_IMPORT_BYTES : 7 * 1024 * 1024;
  try {
    const file = await openAsBlob(path);
    if (file.size <= maxBytes) {
      if (extension === '.xlsx')
        return {
          format: 'xlsx',
          content: Buffer.from(await file.arrayBuffer()).toString('base64'),
        };
      return { format: markdown ? 'markdown' : 'csv', content: await file.text() };
    }
  } catch {
    throw usageFailure('The import must be a readable file.');
  }
  throw usageFailure(`The import exceeds ${maxBytes / (1024 * 1024)} MiB.`);
}

function validateLiveType(type: string): void {
  if (!Value.Check(LiveTypeSchema, type))
    throw usageFailure(`The live type must be one of ${liveTypes}.`);
}

export function registerLiveCommands(
  program: Command,
  runtime: CliRuntime,
  finish: (result: unknown, finalize?: () => Promise<void>) => void,
): void {
  const live = program.command('live').description('Manage live artifacts and push slot data');
  withContext(live.command('create').description('Create a live artifact'))
    .option('--workspace <id>', 'workspace for the new artifact')
    .requiredOption('--type <type>', liveTypes)
    .requiredOption('--title <title>', 'artifact title')
    .requiredOption('--description <description>', 'artifact description')
    .option('--from <file>', 'import Markdown into a doc or slides, or CSV or XLSX into a sheet')
    .option('--slots <file>', 'JSON array of slot declarations')
    .action(
      async (
        options: RemoteContextOptions & {
          type: string;
          title: string;
          description: string;
          slots?: string;
          from?: string;
        },
      ) => {
        validateLiveType(options.type);
        const context = await resolveWorkspaceContext(options, runtime);
        const body = {
          workspaceId: context.workspaceId,
          liveType: options.type,
          title: options.title,
          description: options.description,
          ...(options.from === undefined
            ? {}
            : { importContent: await readImport(options.from, options.type) }),
          ...(options.slots === undefined ? {} : { slots: await readJson(options.slots) }),
        };
        if (!Value.Check(LiveCreateRequestSchema, body))
          throw usageFailure('The live create options are invalid.');
        finish(
          await requestLiveArtifact(
            context,
            { path: '', method: 'POST', body, expectedStatus: 201 },
            LiveCreateResultSchema,
            runtime.fetch,
          ),
        );
      },
    );

  withArtifact(live.command('read').description('Read working live artifact content'))
    .requiredOption('--format <format>', readFormats)
    .action(async (options: ArtifactOptions & { format: string }) => {
      if (!Value.Check(LiveReadFormatSchema, options.format))
        throw usageFailure(`The read format must be one of ${readFormats}.`);
      const context = await resolveRemoteContext(options, runtime);
      finish(await readLive(context, options.artifact, options.format, runtime.fetch));
    });

  withArtifact(live.command('edit').description('Apply typed operations to a live artifact'))
    .requiredOption('--ops <file>', 'JSON array of live edit operations')
    .option('--type <type>', liveTypes, 'doc')
    .option('--status <text>', 'status displayed to viewers')
    .option('--idempotency-key <key>', 'stable operation key for retries')
    .action(
      async (
        options: ArtifactOptions & {
          ops: string;
          type: string;
          status?: string;
          idempotencyKey?: string;
        },
      ) => {
        validateLiveType(options.type);
        const path = `${artifactPath(options.artifact)}/edits`;
        const operations = await readJson(options.ops);
        const context = await resolveRemoteContext(options, runtime);
        const request = {
          liveType: options.type,
          operations,
          ...(options.status === undefined ? {} : { status: options.status }),
          ...(options.idempotencyKey === undefined
            ? {}
            : { idempotencyKey: options.idempotencyKey }),
        };
        if (!Value.Check(LiveEditRequestSchema, request))
          throw usageFailure('The live edit operations are invalid.');
        const fingerprint = createHash('sha256')
          .update(
            JSON.stringify([
              'live.edit',
              context.installationUrl,
              options.profile,
              path,
              resolve(options.ops),
              request,
            ]),
          )
          .digest('hex');
        const journal =
          options.idempotencyKey === undefined
            ? await openPublishOperation(runtime.env, fingerprint)
            : undefined;
        try {
          finish(
            await requestLiveArtifact(
              context,
              {
                path,
                method: 'POST',
                body: {
                  ...request,
                  idempotencyKey: options.idempotencyKey ?? journal?.record.publishIdempotencyKey,
                },
              },
              LiveEditResultSchema,
              runtime.fetch,
            ),
            journal?.complete,
          );
        } catch (error) {
          if (error instanceof CliFailure && !error.envelope.error.retryable)
            await journal?.complete();
          throw error;
        }
      },
    );

  withArtifact(live.command('checkpoint').description('Seal the open edit group')).action(
    async (options: ArtifactOptions) => {
      const path = `${artifactPath(options.artifact)}/checkpoint`;
      const context = await resolveRemoteContext(options, runtime);
      finish(
        await requestLiveArtifact(
          context,
          { path, method: 'POST' },
          LiveCheckpointResultSchema,
          runtime.fetch,
        ),
      );
    },
  );

  withArtifact(live.command('export').description('Export a live artifact'))
    .requiredOption('--format <format>', exportFormats)
    .requiredOption('--output <path>', 'destination file')
    .option('--overwrite', 'replace an existing output file')
    .action(
      async (
        options: ArtifactOptions & { format: string; output: string; overwrite?: boolean },
      ) => {
        const { format, output, overwrite } = options;
        if (!Value.Check(LiveExportFormatSchema, format))
          throw usageFailure(`The export format must be one of ${exportFormats}.`);
        const context = await resolveRemoteContext(options, runtime);
        finish(
          await exportLive(
            context,
            {
              artifactId: options.artifact,
              format,
              output,
              ...(overwrite === undefined ? {} : { overwrite }),
            },
            runtime.fetch,
          ),
        );
      },
    );

  withArtifact(live.command('lock').description('Turn off browser editing')).action(
    async (options: ArtifactOptions) => finish(await setEditMode(options, 'locked', runtime)),
  );
  withArtifact(live.command('unlock').description('Turn on browser editing')).action(
    async (options: ArtifactOptions) => finish(await setEditMode(options, 'open', runtime)),
  );

  withArtifact(live.command('restore').description('Restore a live revision into a new epoch'))
    .requiredOption('--revision <id>', 'source revision ID')
    .requiredOption('--idempotency-key <key>', 'operation key for retries')
    .action(async (options: ArtifactOptions & { revision: string; idempotencyKey: string }) => {
      const body = { revisionId: options.revision, idempotencyKey: options.idempotencyKey };
      if (!Value.Check(LiveRestoreRequestSchema, body))
        throw usageFailure('The live restore options are invalid.');
      const path = `${artifactPath(options.artifact)}/restore`;
      const context = await resolveRemoteContext(options, runtime);
      finish(
        await requestLiveArtifact(
          context,
          { path, method: 'POST', body },
          LiveRestoreResultSchema,
          runtime.fetch,
        ),
      );
    });

  const slots = live.command('slots').description('Manage live data slots');
  withArtifact(slots.command('set').description('Declare or update a live data slot'))
    .requiredOption('--slot <name>', 'slot name')
    .requiredOption('--schema <file>', 'JSON Schema for one row')
    .requiredOption('--mode <mode>', 'replace or append')
    .option('--row-cap <count>', 'maximum rows in one slot version')
    .option('--retain-versions <count>', 'number of versions to keep')
    .option(
      '--stale-after <duration>',
      'stale threshold in seconds or units such as 5m, 2hr, 7d. Use never to clear',
    )
    .action(
      async (
        options: SlotOptions & {
          schema: string;
          mode: string;
          rowCap?: string;
          retainVersions?: string;
          staleAfter?: string;
        },
      ) => {
        const path = slotPath(options);
        const context = await resolveRemoteContext(options, runtime);
        const body = {
          schema: await readJson(options.schema),
          mode: options.mode,
          ...(options.rowCap === undefined ? {} : { rowCap: Number(options.rowCap) }),
          ...(options.retainVersions === undefined
            ? {}
            : { retainVersions: Number(options.retainVersions) }),
          ...(options.staleAfter === undefined
            ? {}
            : { staleAfter: parseStaleAfter(options.staleAfter) }),
        };
        if (!Value.Check(LiveSlotSetRequestSchema, body))
          throw usageFailure('The slot declaration is invalid.');
        finish(
          await requestLiveArtifact(
            context,
            { path, method: 'PUT', body },
            LiveSlotSetResultSchema,
            runtime.fetch,
          ),
        );
      },
    );

  withArtifact(live.command('push').description('Push a version to a live data slot'))
    .requiredOption('--slot <name>', 'slot name')
    .requiredOption('--file <path>', 'JSON array of rows')
    .option('--idempotency-key <key>', 'reuse a specific operation key')
    .action(async (options: SlotOptions & { file: string; idempotencyKey?: string }) => {
      const path = `${slotPath(options)}/versions`;
      const context = await resolveRemoteContext(options, runtime);
      const rows = await readJson(options.file);
      if (!Value.Check(Type.Array(LiveSlotRowSchema), rows))
        throw usageFailure('The file must contain an array of row objects.');

      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify({
            operation: 'live.push',
            installationUrl: context.installationUrl,
            workspaceId: context.workspaceId,
            path,
            profile: options.profile,
            file: resolve(options.file),
            rows,
          }),
        )
        .digest('hex');
      const journal =
        options.idempotencyKey === undefined
          ? await openPublishOperation(runtime.env, fingerprint)
          : undefined;
      const body = {
        rows,
        idempotencyKey: options.idempotencyKey ?? journal?.record.publishIdempotencyKey,
      };
      if (!Value.Check(LiveSlotPushRequestSchema, body))
        throw usageFailure('The idempotency key is invalid.');

      try {
        finish(
          await requestLiveArtifact(
            context,
            { path, method: 'POST', body },
            LiveSlotPushResultSchema,
            runtime.fetch,
          ),
          journal?.complete,
        );
      } catch (error) {
        if (error instanceof CliFailure && !error.envelope.error.retryable)
          await journal?.complete();
        throw error;
      }
    });
}
