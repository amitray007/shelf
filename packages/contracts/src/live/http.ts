import { type Static, type TSchema, Type } from 'typebox';
import { Check } from 'typebox/value';

import {
  OpaqueArtifactIdSchema,
  OpaqueRevisionIdSchema,
  PUBLISHER_METADATA_LIMITS,
} from '../publish.js';
import { WorkspaceIdSchema } from '../workspaces.js';
import {
  LIVE_LIMITS,
  LIVE_XLSX_EXPORT_BYTES,
  LiveEditModeSchema,
  LiveTypeSchema,
} from './model.js';
import {
  LIVE_BOARD_EDIT_LIMIT,
  LiveBoardOperationSchema,
  LiveDataOperationSchema,
  LiveDocOperationSchema,
  LiveSlidesOperationSchema,
  LiveSheetOperationSchema,
} from './operations.js';
import {
  LiveIdempotencyKeySchema,
  LiveSlotDeclarationSchema,
  LiveSlotModeSchema,
  LiveSlotNameSchema,
  LiveSlotRowSchema,
  LiveSlotSettingsSchema,
  LiveSlotStatusSchema,
} from './slots.js';

const additionalProperties = false;
const version = { apiVersion: Type.Literal('v1'), artifactId: OpaqueArtifactIdSchema };
const artifactParams = { id: OpaqueArtifactIdSchema };
const counter = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

export const LiveArtifactParamsSchema = Type.Object(artifactParams, { additionalProperties });
export const LiveSlotParamsSchema = Type.Object(
  { ...artifactParams, slot: LiveSlotNameSchema },
  { additionalProperties },
);

const publisherText = Type.String({
  minLength: 1,
  maxLength: PUBLISHER_METADATA_LIMITS.maxValueLength,
  pattern: '\\S',
});

export const LIVE_XLSX_IMPORT_BYTES = 10 * 1024 * 1024;
const xlsxBase64Length = 4 * Math.ceil(LIVE_XLSX_IMPORT_BYTES / 3);
export const LIVE_CREATE_BODY_BYTES = xlsxBase64Length + 1024 * 1024;

/** Success response limits for the uncompressed JSON envelope. */
export const LIVE_CONTENT_RESPONSE_BYTES = {
  json: 96 * 1024 * 1024,
  markdown: 64 * 1024 * 1024,
  csv: 96 * 1024 * 1024,
  xlsx: 4 * Math.ceil(LIVE_XLSX_EXPORT_BYTES / 3) + 1024,
} as const;

export const LiveCreateRequestSchema = Type.Object(
  {
    workspaceId: WorkspaceIdSchema,
    liveType: LiveTypeSchema,
    title: publisherText,
    description: publisherText,
    importContent: Type.Optional(
      Type.Union([
        Type.Object(
          {
            format: Type.Union([Type.Literal('markdown'), Type.Literal('csv')]),
            content: Type.String({ maxLength: 10 * 1024 * 1024 }),
          },
          { additionalProperties },
        ),
        Type.Object(
          {
            format: Type.Literal('xlsx'),
            content: Type.String({ maxLength: xlsxBase64Length }),
          },
          { additionalProperties },
        ),
      ]),
    ),
    slots: Type.Optional(Type.Array(LiveSlotDeclarationSchema)),
    idempotencyKey: Type.Optional(LiveIdempotencyKeySchema),
  },
  { additionalProperties },
);

export const LiveCreateResultSchema = Type.Object(
  {
    ...version,
    workspaceId: WorkspaceIdSchema,
    kind: Type.Literal('live'),
    liveType: LiveTypeSchema,
    editMode: LiveEditModeSchema,
    epoch: counter,
  },
  { additionalProperties },
);

export const LiveContentQuerySchema = Type.Object(
  {
    format: Type.Optional(
      Type.Union([
        Type.Literal('json'),
        Type.Literal('markdown'),
        Type.Literal('tldr'),
        Type.Literal('csv'),
        Type.Literal('xlsx'),
      ]),
    ),
  },
  { additionalProperties },
);

export const LiveBinaryExportFormatSchema = Type.Union([
  Type.Literal('docx'),
  Type.Literal('html'),
  Type.Literal('pptx'),
]);
export type LiveBinaryExportFormat = Static<typeof LiveBinaryExportFormatSchema>;

export const LiveContentResultSchema = Type.Union([
  Type.Object(
    { ...version, format: Type.Literal('json'), content: Type.Unknown() },
    { additionalProperties },
  ),
  Type.Object(
    { ...version, format: Type.Literal('markdown'), content: Type.String() },
    { additionalProperties },
  ),
  Type.Object(
    { ...version, format: Type.Literal('csv'), content: Type.String() },
    { additionalProperties },
  ),
  Type.Object(
    { ...version, format: Type.Literal('xlsx'), content: Type.String() },
    { additionalProperties },
  ),
  Type.Object(
    {
      ...version,
      format: Type.Literal('tldr'),
      content: Type.Record(Type.String(), Type.Unknown()),
    },
    { additionalProperties },
  ),
]);

function edits<Kind extends string, Operation extends TSchema>(
  liveType: Kind,
  operation: Operation,
  maxItems?: number,
) {
  return Type.Object(
    {
      liveType: Type.Literal(liveType),
      operations: Type.Array(operation, {
        minItems: 1,
        ...(maxItems === undefined ? {} : { maxItems }),
      }),
      status: Type.Optional(Type.String({ maxLength: 128 })),
      idempotencyKey: Type.Optional(LiveIdempotencyKeySchema),
    },
    { additionalProperties },
  );
}

export const LiveEditRequestSchema = Type.Union([
  edits('doc', LiveDocOperationSchema),
  edits('slides', LiveSlidesOperationSchema),
  edits('sheet', LiveSheetOperationSchema),
  edits('data', LiveDataOperationSchema),
  edits('board', LiveBoardOperationSchema, LIVE_BOARD_EDIT_LIMIT),
]);

export const LiveEditInputSchema = Type.Object(
  {
    liveType: Type.Optional(LiveTypeSchema),
    operations: Type.Array(
      Type.Union([
        LiveDocOperationSchema,
        LiveSlidesOperationSchema,
        LiveSheetOperationSchema,
        LiveDataOperationSchema,
        LiveBoardOperationSchema,
      ]),
      { minItems: 1 },
    ),
    status: Type.Optional(Type.String({ maxLength: 128 })),
    idempotencyKey: Type.Optional(LiveIdempotencyKeySchema),
  },
  { additionalProperties },
);

// Validate this shape after the server decides that the edit should be paced.
export const LivePacedEditRequestSchema = Type.Intersect([
  LiveEditRequestSchema,
  Type.Object({ idempotencyKey: LiveIdempotencyKeySchema }),
]);

export const LiveEditResultSchema = Type.Object(
  { ...version, epoch: counter, committedSequence: counter, committedProgress: counter },
  { additionalProperties },
);

export const LiveCheckpointResultSchema = Type.Object(
  { ...version, revisionId: Type.Union([OpaqueRevisionIdSchema, Type.Null()]) },
  { additionalProperties },
);

const slotVersion = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const cursor = Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_-]{1,2048}$' }));
const nextCursor = Type.Union([Type.String(), Type.Null()]);

const { updatedAt, staleAfter, stale } = LiveSlotStatusSchema.properties;
const slotFreshnessFields = { updatedAt, staleAfter, stale };

// Slot fields can grow independently of the CLI release.
const slotSummary = Type.Object(
  {
    slotName: LiveSlotNameSchema,
    mode: LiveSlotModeSchema,
    rowCap: Type.Integer({ minimum: 1 }),
    retainVersions: Type.Integer({ minimum: 1 }),
    ...slotFreshnessFields,
    latestVersion: Type.Union([
      Type.Object({ version: slotVersion, rowCount: counter }),
      Type.Null(),
    ]),
  },
  { additionalProperties: true },
);

export const LiveShowResultSchema = Type.Object(
  {
    ...version,
    kind: Type.Literal('live'),
    liveType: LiveTypeSchema,
    editMode: LiveEditModeSchema,
    epoch: counter,
    title: Type.String(),
    latestSealedRevisionId: Type.Union([OpaqueRevisionIdSchema, Type.Null()]),
    openGroup: Type.Union([
      Type.Object({
        groupId: Type.String(),
        openedAt: Type.String(),
        lastEditAt: Type.String(),
        throughSequence: Type.Optional(counter),
      }),
      Type.Null(),
    ]),
    slots: Type.Array(slotSummary),
  },
  { additionalProperties },
);

export const LiveSlotsListResultSchema = Type.Object(
  { ...version, items: Type.Array(slotSummary) },
  { additionalProperties },
);

export const LiveSlotShowResultSchema = Type.Object(
  {
    ...version,
    slot: Type.Object(
      { ...slotSummary.properties, schema: LiveSlotSettingsSchema.properties.schema },
      { additionalProperties: true },
    ),
  },
  { additionalProperties },
);

export const LiveSlotVersionsQuerySchema = Type.Object(
  { limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), cursor },
  { additionalProperties },
);

export const LiveSlotVersionsResultSchema = Type.Object(
  {
    ...version,
    slotName: LiveSlotNameSchema,
    ...slotFreshnessFields,
    items: Type.Array(
      Type.Object({
        version: slotVersion,
        rowCount: counter,
        actorId: Type.String(),
        createdAt: Type.String(),
      }),
    ),
    nextCursor,
  },
  { additionalProperties },
);

export const LiveSlotRowsQuerySchema = Type.Object(
  {
    version: Type.Optional(slotVersion),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
    cursor,
  },
  { additionalProperties },
);

export const LIVE_SLOT_ROWS_RESPONSE_BYTES = LIVE_LIMITS.stateBytes + 4096;

export const LiveSlotRowsResultSchema = Type.Object(
  {
    ...version,
    slotName: LiveSlotNameSchema,
    version: Type.Union([slotVersion, Type.Null()]),
    createdAt: updatedAt,
    ...slotFreshnessFields,
    rowCount: counter,
    rows: Type.Array(LiveSlotRowSchema),
    nextCursor,
  },
  { additionalProperties: true },
);

export const LiveSlotSetRequestSchema = LiveSlotSettingsSchema;
const slotFreshness = {
  updatedAt: Type.Optional(updatedAt),
  staleAfter: Type.Optional(staleAfter),
  stale: Type.Optional(stale),
};
export const LiveSlotSetResultSchema = Type.Object(
  {
    ...version,
    slot: Type.Object(
      { ...LiveSlotDeclarationSchema.properties, ...slotFreshness },
      { additionalProperties },
    ),
  },
  { additionalProperties },
);
export const LiveSlotPushResultSchema = Type.Object(
  {
    ...version,
    slotName: LiveSlotNameSchema,
    version: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    rowCount: counter,
    replayed: Type.Boolean(),
    ...slotFreshness,
  },
  { additionalProperties },
);

export const LiveEditModeRequestSchema = Type.Object(
  { editMode: LiveEditModeSchema },
  { additionalProperties },
);
export const LiveEditModeResultSchema = Type.Object(
  { ...version, editMode: LiveEditModeSchema },
  { additionalProperties },
);

export type LiveCreateRequest = Static<typeof LiveCreateRequestSchema>;
export type LiveCreateResult = Static<typeof LiveCreateResultSchema>;
export type LiveContentQuery = Static<typeof LiveContentQuerySchema>;
export type LiveContentResult = Static<typeof LiveContentResultSchema>;
export type LiveEditInput = Static<typeof LiveEditInputSchema>;
export type LiveSlotVersionsQuery = Static<typeof LiveSlotVersionsQuerySchema>;
export type LiveSlotRowsQuery = Static<typeof LiveSlotRowsQuerySchema>;
export type LiveEditRequest = Static<typeof LiveEditRequestSchema>;
export type LiveEditResult = Static<typeof LiveEditResultSchema>;
export type LiveCheckpointResult = Static<typeof LiveCheckpointResultSchema>;
export type LiveSlotSetRequest = Static<typeof LiveSlotSetRequestSchema>;
export type LiveSlotSetResult = Static<typeof LiveSlotSetResultSchema>;
export type LiveSlotPushResult = Static<typeof LiveSlotPushResultSchema>;
export type LiveEditModeRequest = Static<typeof LiveEditModeRequestSchema>;
export type LiveEditModeResult = Static<typeof LiveEditModeResultSchema>;

export const LiveRestoreRequestSchema = Type.Object(
  { revisionId: OpaqueRevisionIdSchema, idempotencyKey: LiveIdempotencyKeySchema },
  { additionalProperties },
);
export const LiveRestoreResultSchema = Type.Object(
  { ...version, revisionId: OpaqueRevisionIdSchema, epoch: counter, previousEpoch: counter },
  { additionalProperties },
);
export type LiveRestoreRequest = Static<typeof LiveRestoreRequestSchema>;

export function isLiveArtifactSettings(value: unknown): value is LiveCreateResult {
  return Check(LiveCreateResultSchema, value);
}

export function isLiveEditModeResult(value: unknown): value is LiveEditModeResult {
  return Check(LiveEditModeResultSchema, value);
}
