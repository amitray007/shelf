import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  LiveCheckpointResultSchema,
  LiveContentResultSchema,
  LiveCreateRequestSchema,
  LiveCreateResultSchema,
  LiveDataOperationSchema,
  LiveDocOperationSchema,
  LiveEditModeResultSchema,
  LiveEditRequestSchema,
  LiveEditResultSchema,
  LiveIdempotencyKeySchema,
  LiveRestoreRequestSchema,
  LiveRestoreResultSchema,
  LiveSlotNameSchema,
  LiveSlotPushRequestSchema,
  LiveSlotPushResultSchema,
  OpaqueArtifactIdSchema,
} from '@shelf/contracts';
import { Type, type Static, type TObject } from 'typebox';
import { Value } from 'typebox/value';

import { getArtifact, listArtifacts, requestLiveArtifact } from '../client.js';
import type { WorkspaceRemoteContext } from '../context.js';
import { CliFailure, failure, redactEnvelope } from '../output.js';
import type { CliRuntime } from '../runtime.js';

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

function liveTools(context: WorkspaceRemoteContext, fetch: CliRuntime['fetch']) {
  return [
    tool(
      'live_create',
      'Create a live document.',
      Type.Object(
        {
          title: LiveCreateRequestSchema.properties.title,
          description: LiveCreateRequestSchema.properties.description,
          slots: LiveCreateRequestSchema.properties.slots,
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
            body: { ...input, liveType: 'doc', workspaceId: context.workspaceId },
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
          format: Type.Union([Type.Literal('json'), Type.Literal('markdown')]),
        },
        exact,
      ),
      (input) =>
        requestLiveArtifact(
          context,
          {
            path: `/${input.artifactId}/content?format=${input.format}`,
            method: 'GET',
          },
          LiveContentResultSchema,
          fetch,
        ),
    ),
    tool(
      'live_edit',
      'Apply operations to a document or dashboard and wait for commit.',
      Type.Object(
        {
          artifactId,
          liveType: Type.Optional(Type.Union([Type.Literal('doc'), Type.Literal('data')])),
          operations: Type.Array(Type.Union([LiveDocOperationSchema, LiveDataOperationSchema]), {
            minItems: 1,
          }),
          status: Type.Optional(Type.String({ maxLength: 128 })),
          idempotencyKey: LiveIdempotencyKeySchema,
        },
        exact,
      ),
      async ({ artifactId: id, liveType = 'doc', ...input }) => {
        const body = { ...input, liveType };
        if (!Value.Check(LiveEditRequestSchema, body))
          throw failure('INVALID_REQUEST', 'The live edit operations are invalid.');
        return requestLiveArtifact(
          context,
          {
            path: `/${id}/edits`,
            method: 'POST',
            body,
          },
          LiveEditResultSchema,
          fetch,
        );
      },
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

export async function serveMcp(
  context: WorkspaceRemoteContext,
  runtime: CliRuntime,
  version: string,
) {
  const tools = [...liveTools(context, runtime.fetch), ...catalogTools(context, runtime.fetch)];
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
