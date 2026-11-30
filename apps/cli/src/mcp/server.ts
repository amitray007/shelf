import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  ArtifactListKindSchema,
  LiveCheckpointResultSchema,
  LiveCreateRequestSchema,
  LiveCreateResultSchema,
  LiveEditModeResultSchema,
  LiveEditResultSchema,
  LiveIdempotencyKeySchema,
  LiveRestoreRequestSchema,
  LiveRestoreResultSchema,
  LiveSlotNameSchema,
  LiveSlotRowsQuerySchema,
  LiveSlotVersionsQuerySchema,
  LiveSlotPushRequestSchema,
  LiveSlotPushResultSchema,
  LiveSlotSetRequestSchema,
  LiveSlotSetResultSchema,
  LiveTypeSchema,
  OpaqueArtifactIdSchema,
  ShareCreateInputSchema,
} from '@shelf/contracts';
import { Type, type Static, type TObject } from 'typebox';
import { Value } from 'typebox/value';

import {
  createShare,
  ensureArtifactDefaultShares,
  getArtifact,
  listArtifactRevisions,
  listArtifacts,
  listShares,
  requestLiveArtifact,
} from '../client.js';
import {
  exportLive,
  LiveExportFormatSchema,
  LiveReadFormatSchema,
  readLive,
  showLive,
  listLiveSlots,
  showLiveSlot,
  listLiveSlotVersions,
  listLiveSlotRows,
} from '../commands/live.js';
import type { WorkspaceRemoteContext } from '../context.js';
import { CliFailure, failure, redactEnvelope } from '../output.js';
import type { CliRuntime } from '../runtime.js';
import { McpLiveOperationSchema, operationsDescription } from './live-operations.js';

function tool<S extends TObject>(
  name: string,
  description: string,
  schema: S,
  run: (input: Static<S>) => Promise<unknown>,
) {
  const definition: Tool = {
    name,
    description,
    inputSchema: { ...(schema as TObject), type: 'object' },
  };
  return {
    definition,
    run(input: unknown) {
      if (!Value.Check(schema, input))
        throw failure('INVALID_REQUEST', 'The tool arguments are invalid.');
      return run(input);
    },
  };
}

const artifactId = OpaqueArtifactIdSchema;
const exact = { additionalProperties: false };

function isOutside(root: string, path: string): boolean {
  const local = relative(root, path);
  return local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local);
}

function hasDotSegment(path: string): boolean {
  return path.split(sep).some((segment) => segment.startsWith('.'));
}

async function exportPath(root: string, output: string): Promise<string> {
  const path = resolve(root, output);
  const error = () =>
    failure('INVALID_REQUEST', 'Export to a file inside the MCP working directory.');
  const segments = output.split(process.platform === 'win32' ? /[\\/]/u : '/');
  if (
    path === root ||
    isOutside(root, path) ||
    hasDotSegment(relative(root, path)) ||
    segments.includes('.') ||
    segments.includes('..')
  )
    throw error();
  const parent = await realpath(dirname(path)).catch(() => {
    throw error();
  });
  if (isOutside(root, parent) || hasDotSegment(relative(root, parent))) throw error();
  const destination = resolve(parent, basename(path));
  const existing = await lstat(destination).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== 'ENOENT') throw error();
  });
  if (existing !== undefined && !existing.isFile()) throw error();
  return destination;
}

function liveTools(
  context: WorkspaceRemoteContext,
  fetch: CliRuntime['fetch'],
  exportRoot: string,
) {
  const slot = { artifactId, slotName: LiveSlotNameSchema };
  return [
    tool(
      'live_show',
      'Show live artifact metadata and slot summaries.',
      Type.Object({ artifactId }, exact),
      ({ artifactId: id }) => showLive(context, id, fetch),
    ),
    tool(
      'live_slots_list',
      'List live slots and their latest versions.',
      Type.Object({ artifactId }, exact),
      ({ artifactId: id }) => listLiveSlots(context, id, fetch),
    ),
    tool(
      'live_slots_show',
      'Show a live slot and its JSON Schema.',
      Type.Object(slot, exact),
      ({ artifactId: id, slotName }) =>
        showLiveSlot(context, { artifact: id, slot: slotName }, fetch),
    ),
    tool(
      'live_slots_versions',
      'List retained versions for a live slot. Pass nextCursor back as cursor.',
      Type.Object({ ...slot, ...LiveSlotVersionsQuerySchema.properties }, exact),
      ({ artifactId: id, slotName, ...page }) =>
        listLiveSlotVersions(context, { artifact: id, slot: slotName }, page, fetch),
    ),
    tool(
      'live_slots_rows',
      'Read a page from a projected chart slot. Pass nextCursor back as cursor.',
      Type.Object({ ...slot, ...LiveSlotRowsQuerySchema.properties }, exact),
      ({ artifactId: id, slotName, ...page }) =>
        listLiveSlotRows(context, { artifact: id, slot: slotName }, page, fetch),
    ),
    tool(
      'live_create',
      'Create a live doc, sheet, slides, data or board artifact.',
      Type.Object(
        {
          liveType: LiveTypeSchema,
          importContent: LiveCreateRequestSchema.properties.importContent,
          title: LiveCreateRequestSchema.properties.title,
          description: LiveCreateRequestSchema.properties.description,
          slots: LiveCreateRequestSchema.properties.slots,
          idempotencyKey: {
            ...LiveIdempotencyKeySchema,
            description: 'Reuse this key to retry the same creation request.',
          },
        },
        exact,
      ),
      (input) =>
        requestLiveArtifact(
          context,
          {
            path: '',
            method: 'POST',
            expectedStatus: 201,
            body: { ...input, workspaceId: context.workspaceId },
          },
          LiveCreateResultSchema,
          fetch,
        ),
    ),
    tool(
      'live_read',
      'Read working live artifact content.',
      Type.Object(
        {
          artifactId,
          format: LiveReadFormatSchema,
        },
        exact,
      ),
      (input) => readLive(context, input.artifactId, input.format, fetch),
    ),
    tool(
      'live_export',
      'Export working content to a local file and return its absolute path, media type and byte count.',
      Type.Object(
        {
          artifactId,
          format: LiveExportFormatSchema,
          output: Type.String({
            minLength: 1,
            description: 'Destination inside the MCP server working directory.',
          }),
          overwrite: Type.Optional(
            Type.Boolean({ description: 'Allow replacing an existing file.' }),
          ),
        },
        exact,
      ),
      async (input) =>
        exportLive(
          context,
          { ...input, output: await exportPath(exportRoot, input.output) },
          fetch,
        ),
    ),
    tool(
      'live_history',
      'List sealed revisions with live groups, contributors and steps. Use nextCursor to read more.',
      Type.Object(
        {
          artifactId,
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          cursor: Type.Optional(Type.String({ maxLength: 1024 })),
          order: Type.Optional(Type.Union([Type.Literal('newest'), Type.Literal('oldest')])),
        },
        exact,
      ),
      (input) =>
        listArtifactRevisions(
          { ...context, ...input, limit: input.limit ?? 20, order: input.order ?? 'newest' },
          fetch === undefined ? undefined : { fetch },
        ),
    ),
    tool(
      'live_edit',
      operationsDescription,
      Type.Object(
        {
          artifactId,
          liveType: Type.Optional({
            ...LiveTypeSchema,
            description: 'Defaults to the artifact type.',
          }),
          operations: Type.Array(McpLiveOperationSchema, {
            minItems: 1,
            description:
              'Operation batch in apply order. Use operations for the selected liveType.',
          }),
          status: Type.Optional(
            Type.String({ maxLength: 128, description: 'Status displayed to viewers.' }),
          ),
          idempotencyKey: {
            ...LiveIdempotencyKeySchema,
            description: 'Reuse this key to retry an identical batch.',
          },
        },
        exact,
      ),
      ({ artifactId: id, ...body }) =>
        requestLiveArtifact(
          context,
          {
            path: `/${id}/edits`,
            method: 'POST',
            body,
          },
          LiveEditResultSchema,
          fetch,
        ),
    ),
    tool(
      'live_checkpoint',
      'Seal an open edit group.',
      Type.Object({ artifactId }, exact),
      (input) =>
        requestLiveArtifact(
          context,
          {
            path: `/${input.artifactId}/checkpoint`,
            method: 'POST',
          },
          LiveCheckpointResultSchema,
          fetch,
        ),
    ),
    tool(
      'live_slots_set',
      'Declare or update a live data slot with a JSON Schema for each row.',
      Type.Object(
        { artifactId, slotName: LiveSlotNameSchema, ...LiveSlotSetRequestSchema.properties },
        exact,
      ),
      ({ artifactId: id, slotName, ...body }) =>
        requestLiveArtifact(
          context,
          { path: `/${id}/slots/${slotName}`, method: 'PUT', body },
          LiveSlotSetResultSchema,
          fetch,
        ),
    ),
    tool(
      'live_push',
      'Push a version to a live data slot.',
      Type.Object(
        {
          artifactId,
          slotName: LiveSlotNameSchema,
          ...LiveSlotPushRequestSchema.properties,
        },
        exact,
      ),
      ({ artifactId: id, slotName, ...body }) =>
        requestLiveArtifact(
          context,
          {
            path: `/${id}/slots/${slotName}/versions`,
            method: 'POST',
            body,
          },
          LiveSlotPushResultSchema,
          fetch,
        ),
    ),
    tool(
      'live_lock',
      'Set the browser edit mode.',
      Type.Object(
        {
          artifactId,
          editMode: Type.Union([Type.Literal('locked'), Type.Literal('open')]),
        },
        exact,
      ),
      ({ artifactId: id, ...body }) =>
        requestLiveArtifact(
          context,
          {
            path: `/${id}/edit-mode`,
            method: 'POST',
            body,
          },
          LiveEditModeResultSchema,
          fetch,
        ),
    ),
    tool(
      'live_unlock',
      'Turn on browser editing for a live artifact.',
      Type.Object({ artifactId }, exact),
      ({ artifactId: id }) =>
        requestLiveArtifact(
          context,
          { path: `/${id}/edit-mode`, method: 'POST', body: { editMode: 'open' } },
          LiveEditModeResultSchema,
          fetch,
        ),
    ),
    tool(
      'live_restore',
      'Restore a sealed revision into a new epoch.',
      Type.Object(
        {
          artifactId,
          ...LiveRestoreRequestSchema.properties,
        },
        exact,
      ),
      ({ artifactId: id, ...body }) =>
        requestLiveArtifact(
          context,
          {
            path: `/${id}/restore`,
            method: 'POST',
            body,
          },
          LiveRestoreResultSchema,
          fetch,
        ),
    ),
  ];
}

function catalogTools(context: WorkspaceRemoteContext, fetch: CliRuntime['fetch']) {
  return [
    tool(
      'artifacts_list',
      'List artifacts in the active workspace.',
      Type.Object(
        {
          search: Type.Optional(Type.String({ maxLength: 255 })),
          kind: Type.Optional(ArtifactListKindSchema),
          liveType: Type.Optional(LiveTypeSchema),
          cursor: Type.Optional(Type.String({ maxLength: 1024 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
        },
        exact,
      ),
      (input) =>
        listArtifacts(
          { ...context, ...input, limit: input.limit ?? 20, sort: 'updated', order: 'desc' },
          fetch === undefined ? undefined : { fetch },
        ),
    ),
    tool('artifacts_show', 'Show an artifact by ID.', Type.Object({ artifactId }, exact), (input) =>
      getArtifact({ ...context, ...input }, fetch === undefined ? undefined : { fetch }),
    ),
  ];
}

function shareTools(context: WorkspaceRemoteContext, fetch: CliRuntime['fetch']) {
  const dependencies = fetch === undefined ? undefined : { fetch };
  return [
    tool(
      'shares_defaults',
      'Get the prepared Latest Public and Protected links with absolute URLs. Keep Protected URLs confidential.',
      Type.Object({ artifactId }, exact),
      (input) => ensureArtifactDefaultShares({ ...context, ...input }, dependencies),
    ),
    tool(
      'shares_create',
      'Create a Public or Protected share and return its absolute URL. Keep Protected URLs confidential.',
      Type.Object(
        {
          artifactId,
          input: ShareCreateInputSchema,
          idempotencyKey: Type.String({ minLength: 1, maxLength: 128 }),
        },
        exact,
      ),
      (input) => createShare({ ...context, ...input }, dependencies),
    ),
    tool(
      'shares_list',
      'List shares with absolute URLs. Pass nextCursor back as cursor. Keep Protected URLs confidential.',
      Type.Object(
        {
          cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
        },
        exact,
      ),
      (input) => listShares({ ...context, ...input, limit: input.limit ?? 20 }, dependencies),
    ),
  ];
}

export async function serveMcp(
  context: WorkspaceRemoteContext,
  runtime: CliRuntime,
  version: string,
) {
  const exportRoot = await realpath(process.cwd());
  const tools = [
    ...liveTools(context, runtime.fetch, exportRoot),
    ...catalogTools(context, runtime.fetch),
    ...shareTools(context, runtime.fetch),
  ];
  const server = new Server({ name: 'shelf', version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map(({ definition }) => definition),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const selected = tools.find(({ definition }) => definition.name === params.name);
      if (selected === undefined) throw failure('INVALID_REQUEST', 'The tool does not exist.');
      const result = await selected.run(params.arguments ?? {});
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      const envelope =
        error instanceof CliFailure
          ? error.envelope
          : failure('INTERNAL_ERROR', 'The Shelf tool failed.').envelope;
      const redacted = redactEnvelope(
        redactEnvelope(envelope, context.token),
        runtime.env.SHELF_TOKEN,
      );
      return {
        isError: true,
        structuredContent: redacted,
        content: [{ type: 'text', text: JSON.stringify(redacted) }],
      };
    }
  });
  const closed = Promise.withResolvers<undefined>();
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- The SDK exposes an onclose callback.
  server.onclose = () => closed.resolve(undefined);
  const end = () => void server.close();
  process.stdin.once('end', end);
  try {
    await server.connect(new StdioServerTransport());
    await closed.promise;
  } finally {
    process.stdin.off('end', end);
  }
}
