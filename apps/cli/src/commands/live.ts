import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { extname, resolve } from 'node:path';
import {
  LIVE_CONTENT_RESPONSE_BYTES,
  LIVE_CREATE_BODY_BYTES,
  LIVE_LIMITS,
  LIVE_SLOT_ROWS_RESPONSE_BYTES,
  LIVE_XLSX_IMPORT_BYTES,
  LiveBinaryExportFormatSchema,
  LiveCheckpointResultSchema,
  LiveContentResultSchema,
  LiveEditInputSchema,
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
  LiveShowResultSchema,
  LiveSlotsListResultSchema,
  LiveSlotShowResultSchema,
  LiveSlotNameSchema,
  LiveSlotRowsQuerySchema,
  LiveSlotRowsResultSchema,
  LiveSlotVersionsQuerySchema,
  LiveSlotVersionsResultSchema,
  type LiveSlotRowsQuery,
  type LiveSlotVersionsQuery,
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
import { openPublishOperation, runKeyedOperation } from '../operation-journal.js';
import { failure, isDefinitiveRejection, usageFailure } from '../output.js';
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

function jsonInput(runtime: CliRuntime) {
  let stdinUsed = false;
  return async (path: string) => {
    if (path === '-' && stdinUsed) throw usageFailure('Only one option can read from stdin.');
    let bytes: Buffer | undefined;
    try {
      if (path === '-') {
        stdinUsed = true;
        let size = 0;
        const chunks: Uint8Array[] = [];
        for await (const chunk of runtime.stdin ?? process.stdin) {
          size += chunk.byteLength;
          if (size > LIVE_LIMITS.stateBytes) break;
          chunks.push(chunk);
        }
        if (size <= LIVE_LIMITS.stateBytes) bytes = Buffer.concat(chunks, size);
      } else {
        const blob = await openAsBlob(path);
        if (blob.size <= LIVE_LIMITS.stateBytes) bytes = Buffer.from(await blob.arrayBuffer());
      }
      if (bytes !== undefined) {
        return {
          value: JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/u, '')) as unknown,
          identity:
            path === '-'
              ? `stdin:${createHash('sha256').update(bytes).digest('hex')}`
              : resolve(path),
        };
      }
    } catch {
      throw usageFailure('The input must be readable JSON.');
    }
    throw usageFailure('The input exceeds 10 MiB.');
  };
}

export function showLive(context: RemoteContext, id: string, fetch: CliRuntime['fetch']) {
  return requestLiveArtifact(
    context,
    {
      path: artifactPath(id),
      method: 'GET',
      maxResponseBytes: LIVE_SLOT_ROWS_RESPONSE_BYTES,
    },
    LiveShowResultSchema,
    fetch,
  );
}

export function listLiveSlots(context: RemoteContext, id: string, fetch: CliRuntime['fetch']) {
  return requestLiveArtifact(
    context,
    {
      path: `${artifactPath(id)}/slots`,
      method: 'GET',
      maxResponseBytes: LIVE_SLOT_ROWS_RESPONSE_BYTES,
    },
    LiveSlotsListResultSchema,
    fetch,
  );
}

export function showLiveSlot(
  context: RemoteContext,
  options: SlotOptions,
  fetch: CliRuntime['fetch'],
) {
  return requestLiveArtifact(
    context,
    {
      path: `${slotPath(options)}/settings`,
      method: 'GET',
      maxResponseBytes: LIVE_CREATE_BODY_BYTES,
    },
    LiveSlotShowResultSchema,
    fetch,
  );
}

function slotPagePath(options: SlotOptions, path: string, page: LiveSlotRowsQuery): string {
  const query = new URLSearchParams();
  if (page.limit !== undefined) query.set('limit', String(page.limit));
  if (page.cursor !== undefined) query.set('cursor', page.cursor);
  if (page.version !== undefined) query.set('version', String(page.version));
  const search = query.toString();
  return `${slotPath(options)}/${path}${search === '' ? '' : `?${search}`}`;
}

export function listLiveSlotVersions(
  context: RemoteContext,
  options: SlotOptions,
  page: LiveSlotVersionsQuery,
  fetch: CliRuntime['fetch'],
) {
  return requestLiveArtifact(
    context,
    {
      path: slotPagePath(options, 'versions', page),
      method: 'GET',
    },
    LiveSlotVersionsResultSchema,
    fetch,
  );
}

export function listLiveSlotRows(
  context: RemoteContext,
  options: SlotOptions,
  page: LiveSlotRowsQuery,
  fetch: CliRuntime['fetch'],
) {
  return requestLiveArtifact(
    context,
    {
      path: slotPagePath(options, 'rows', page),
      method: 'GET',
      maxResponseBytes: LIVE_SLOT_ROWS_RESPONSE_BYTES,
    },
    LiveSlotRowsResultSchema,
    fetch,
  );
}

function positiveInteger(text: string | undefined, field: string) {
  if (text === undefined) return undefined;
  const value = Number(text);
  if (!/^\d+$/u.test(text) || !Number.isSafeInteger(value) || value < 1)
    throw usageFailure(`The ${field} must be a positive integer.`);
  return value;
}

function withPage(command: Command, limit: string) {
  return command
    .option('--limit <count>', limit)
    .option('--cursor <cursor>', 'cursor from the previous page');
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
  const readInput = jsonInput(runtime);
  const readJson = async (path: string) => (await readInput(path)).value;
  const live = program.command('live').description('Manage live artifacts and push slot data');
  withContext(live.command('create').description('Create a live artifact'))
    .option('--workspace <id>', 'workspace for the new artifact')
    .requiredOption('--type <type>', liveTypes)
    .requiredOption('--title <title>', 'artifact title')
    .requiredOption('--description <description>', 'artifact description')
    .option('--from <file>', 'import Markdown into a doc or slides, or CSV or XLSX into a sheet')
    .option('--slots <file>', 'JSON array of slot declarations, or - for stdin')
    .option('--idempotency-key <key>', 'stable operation key for retries')
    .action(
      async (
        options: RemoteContextOptions & {
          type: string;
          title: string;
          description: string;
          slots?: string;
          from?: string;
          idempotencyKey?: string;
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
        const { output, finalize } = await runKeyedOperation(
          runtime.env,
          {
            idempotencyKey: options.idempotencyKey,
            keyPrefix: 'live-create',
            identity: [context.installationUrl, options.profile, body],
          },
          (idempotencyKey) =>
            requestLiveArtifact(
              context,
              {
                path: '',
                method: 'POST',
                body: { ...body, idempotencyKey },
                expectedStatus: 201,
              },
              LiveCreateResultSchema,
              runtime.fetch,
            ),
        );
        finish(output, finalize);
      },
    );

  withArtifact(
    live.command('show').description('Show live artifact metadata and slot summaries'),
  ).action(async (options: ArtifactOptions) => {
    const context = await resolveRemoteContext(options, runtime);
    finish(await showLive(context, options.artifact, runtime.fetch));
  });

  withArtifact(live.command('read').description('Read working live artifact content'))
    .requiredOption('--format <format>', readFormats)
    .action(async (options: ArtifactOptions & { format: string }) => {
      if (!Value.Check(LiveReadFormatSchema, options.format))
        throw usageFailure(`The read format must be one of ${readFormats}.`);
      const context = await resolveRemoteContext(options, runtime);
      finish(await readLive(context, options.artifact, options.format, runtime.fetch));
    });

  withArtifact(live.command('edit').description('Apply typed operations to a live artifact'))
    .requiredOption('--ops <file>', 'JSON array of live edit operations, or - for stdin')
    .option('--type <type>', `${liveTypes}; defaults to the artifact type`)
    .option('--status <text>', 'status displayed to viewers')
    .option('--idempotency-key <key>', 'stable operation key for retries')
    .action(
      async (
        options: ArtifactOptions & {
          ops: string;
          type?: string;
          status?: string;
          idempotencyKey?: string;
        },
      ) => {
        if (options.type !== undefined) validateLiveType(options.type);
        const path = `${artifactPath(options.artifact)}/edits`;
        const { value: operations, identity } = await readInput(options.ops);
        const context = await resolveRemoteContext(options, runtime);
        const request = {
          ...(options.type === undefined ? {} : { liveType: options.type }),
          operations,
          ...(options.status === undefined ? {} : { status: options.status }),
          ...(options.idempotencyKey === undefined
            ? {}
            : { idempotencyKey: options.idempotencyKey }),
        };
        if (!Value.Check(LiveEditInputSchema, request))
          throw usageFailure('The live edit operations are invalid.');
        const fingerprint = createHash('sha256')
          .update(
            JSON.stringify([
              'live.edit',
              context.installationUrl,
              options.profile,
              path,
              identity,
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
          if (isDefinitiveRejection(error)) await journal?.complete();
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
  withArtifact(
    slots.command('list').description('List live slots and their latest versions'),
  ).action(async (options: ArtifactOptions) => {
    const context = await resolveRemoteContext(options, runtime);
    finish(await listLiveSlots(context, options.artifact, runtime.fetch));
  });
  withArtifact(slots.command('show').description('Show a live slot and its JSON Schema'))
    .requiredOption('--slot <name>', 'slot name')
    .action(async (options: SlotOptions) => {
      const context = await resolveRemoteContext(options, runtime);
      finish(await showLiveSlot(context, options, runtime.fetch));
    });
  withPage(
    withArtifact(
      slots.command('versions').description('List retained versions for a live slot'),
    ).requiredOption('--slot <name>', 'slot name'),
    'versions per page (1-100, default 20)',
  ).action(async (options: SlotOptions & { limit?: string; cursor?: string }) => {
    const limit = positiveInteger(options.limit, 'limit');
    const page = {
      ...(limit === undefined ? {} : { limit }),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    };
    if (!Value.Check(LiveSlotVersionsQuerySchema, page))
      throw usageFailure('The version page options are invalid.');
    const context = await resolveRemoteContext(options, runtime);
    finish(await listLiveSlotVersions(context, options, page, runtime.fetch));
  });
  withPage(
    withArtifact(slots.command('rows').description('Read rows from a projected chart slot'))
      .requiredOption('--slot <name>', 'slot name')
      .option('--version <id>', 'slot version number, defaults to the latest'),
    'rows per page (1-1000, default 100)',
  ).action(async (options: SlotOptions & { version?: string; limit?: string; cursor?: string }) => {
    const version = positiveInteger(options.version, 'version');
    const limit = positiveInteger(options.limit, 'limit');
    const page = {
      ...(version === undefined ? {} : { version }),
      ...(limit === undefined ? {} : { limit }),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    };
    if (!Value.Check(LiveSlotRowsQuerySchema, page))
      throw usageFailure('The row page options are invalid.');
    const context = await resolveRemoteContext(options, runtime);
    finish(await listLiveSlotRows(context, options, page, runtime.fetch));
  });

  withArtifact(slots.command('set').description('Declare or update a live data slot'))
    .requiredOption('--slot <name>', 'slot name')
    .requiredOption('--schema <file>', 'JSON Schema for one row')
    .requiredOption('--mode <mode>', 'replace or append')
    .option('--row-cap <count>', 'maximum rows in one slot version. Omit to keep the current value')
    .option(
      '--retain-versions <count>',
      'number of versions to keep. Omit to keep the current value',
    )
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
    .requiredOption('--file <path>', 'JSON array of rows, or - for stdin')
    .option('--idempotency-key <key>', 'reuse a specific operation key')
    .action(async (options: SlotOptions & { file: string; idempotencyKey?: string }) => {
      const path = `${slotPath(options)}/versions`;
      const context = await resolveRemoteContext(options, runtime);
      const { value: rows, identity } = await readInput(options.file);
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
            file: identity,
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
        if (isDefinitiveRejection(error)) await journal?.complete();
        throw error;
      }
    });
}
