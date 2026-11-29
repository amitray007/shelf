import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { extname, resolve } from 'node:path';
import {
  LIVE_LIMITS,
  LiveCheckpointResultSchema,
  LiveContentResultSchema,
  LiveEditRequestSchema,
  LiveEditResultSchema,
  LiveCreateRequestSchema,
  LiveCreateResultSchema,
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
  OpaqueArtifactIdSchema,
} from '@shelf/contracts';
import type { Command } from 'commander';
import { Type } from 'typebox';
import { Value } from 'typebox/value';

import { downloadToPath } from '../download.js';
import { downloadLivePptx, requestLiveArtifact } from '../client.js';
import {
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

export function artifactPath(value: string): string {
  if (!Value.Check(OpaqueArtifactIdSchema, value))
    throw usageFailure('The artifact ID is invalid.');
  return `/${value}`;
}

function slotPath(options: SlotOptions): string {
  if (!Value.Check(LiveSlotNameSchema, options.slot))
    throw usageFailure('The slot name is invalid.');
  return `${artifactPath(options.artifact)}/slots/${options.slot}`;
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

async function readLive(
  options: ArtifactOptions,
  format: 'json' | 'markdown' | 'csv' | 'xlsx',
  runtime: CliRuntime,
) {
  const path = `${artifactPath(options.artifact)}/content?format=${format}`;
  const context = await resolveRemoteContext(options, runtime);
  return requestLiveArtifact(
    context,
    { path, method: 'GET' },
    LiveContentResultSchema,
    runtime.fetch,
  );
}

async function readSheetImport(path: string, type: string) {
  const extension = extname(path).toLowerCase();
  if (type !== 'sheet' || (extension !== '.csv' && extension !== '.xlsx'))
    throw usageFailure('Use --from with a CSV or XLSX file and --type sheet.');
  let file: Blob;
  try {
    file = await openAsBlob(path);
  } catch {
    throw usageFailure('The sheet import must be a readable file.');
  }
  if (file.size > 7 * 1024 * 1024) throw usageFailure('The sheet import exceeds 7 MiB.');
  return extension === '.csv'
    ? { format: 'csv', content: await file.text() }
    : { format: 'xlsx', content: Buffer.from(await file.arrayBuffer()).toString('base64') };
}

export function registerLiveCommands(
  program: Command,
  runtime: CliRuntime,
  finish: (result: unknown, finalize?: () => Promise<void>) => void,
): void {
  const live = program.command('live').description('Manage live artifacts and push slot data');
  withContext(live.command('create').description('Create a live artifact'))
    .option('--workspace <id>', 'workspace for the new artifact')
    .requiredOption('--type <type>', 'doc, sheet, slides, data, or board')
    .requiredOption('--title <title>', 'artifact title')
    .requiredOption('--description <description>', 'artifact description')
    .option('--from <file>', 'import a CSV or XLSX file into a sheet')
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
        const context = await resolveWorkspaceContext(options, runtime);
        const body = {
          workspaceId: context.workspaceId,
          liveType: options.type,
          title: options.title,
          description: options.description,
          ...(options.from === undefined
            ? {}
            : { importContent: await readSheetImport(options.from, options.type) }),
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
    .requiredOption('--format <format>', 'markdown, json or csv')
    .action(async (options: ArtifactOptions & { format: string }) => {
      if (options.format !== 'json' && options.format !== 'markdown' && options.format !== 'csv')
        throw usageFailure('The read format must be json, markdown or csv.');
      finish(await readLive(options, options.format, runtime));
    });

  withArtifact(live.command('edit').description('Apply typed operations to a live artifact'))
    .requiredOption('--ops <file>', 'JSON array of live edit operations')
    .option('--type <type>', 'doc, data or sheet', 'doc')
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
    .requiredOption('--format <format>', 'markdown, docx, pptx, csv or xlsx')
    .requiredOption('--output <path>', 'destination file')
    .option('--overwrite', 'replace an existing output file')
    .action(
      async (
        options: ArtifactOptions & { format: string; output: string; overwrite?: boolean },
      ) => {
        const { format, output, overwrite } = options;
        if (
          format !== 'markdown' &&
          format !== 'docx' &&
          format !== 'pptx' &&
          format !== 'csv' &&
          format !== 'xlsx'
        )
          throw usageFailure('The export format must be markdown, docx, pptx, csv or xlsx.');
        finish(
          await downloadToPath(
            {
              outputPath: output,
              ...(overwrite === undefined ? {} : { overwrite }),
              failureMessage: 'Could not write the live export.',
            },
            async () => {
              if (format === 'pptx') {
                artifactPath(options.artifact);
                const context = await resolveRemoteContext(options, runtime);
                return downloadLivePptx(context, options.artifact, runtime.fetch);
              }
              const result = await readLive(options, format === 'docx' ? 'json' : format, runtime);
              let bytes: Uint8Array;
              if (format === 'docx' && result.format === 'json') {
                const { exportDocx } = await import('./live-docx.js');
                bytes = await exportDocx(result.content);
              } else if (format !== 'docx' && result.format === format) {
                bytes = Buffer.from(result.content, format === 'xlsx' ? 'base64' : 'utf8');
              } else {
                throw failure('INTERNAL_ERROR', 'Shelf returned a different document format.');
              }
              return {
                body: new ReadableStream({
                  start(controller) {
                    controller.enqueue(bytes);
                    controller.close();
                  },
                }),
                mediaType:
                  format === 'docx'
                    ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
                    : format === 'xlsx'
                      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                      : format === 'csv'
                        ? 'text/csv'
                        : 'text/markdown',
                byteCount: bytes.byteLength,
                entityTag: null,
              };
            },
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
    .action(
      async (
        options: SlotOptions & {
          schema: string;
          mode: string;
          rowCap?: string;
          retainVersions?: string;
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
