import { type Static, Type } from 'typebox';
import { Check } from 'typebox/value';

import {
  OpaqueArtifactIdSchema,
  OpaqueRevisionIdSchema,
  PUBLISH_OPERATION,
  PUBLISHER_METADATA_LIMITS,
} from './publish.js';
import { LiveTypeSchema } from './live/model.js';
import { ShareCreateResultSchema } from './shares.js';

export const ArtifactListKindSchema = Type.Union([Type.Literal('live'), Type.Literal('static')]);
export type ArtifactListKind = Static<typeof ArtifactListKindSchema>;

const IsoInstantSchema = Type.String({
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$',
});

const CursorSchema = Type.Union([Type.String({ minLength: 1, maxLength: 2048 }), Type.Null()]);

export const ArtifactNameSchema = Type.String({
  minLength: 1,
  maxLength: 255,
  pattern: '^(?!\\s*$)[^\\u0000-\\u001F\\u007F]+$',
});

export const ArtifactRetentionModeSchema = Type.Union(
  [Type.Literal('automatic'), Type.Literal('keep')],
  { $id: 'ArtifactRetentionMode' },
);

export const ArtifactRetentionSchema = Type.Object(
  {
    mode: ArtifactRetentionModeSchema,
    trashAt: Type.Union([IsoInstantSchema, Type.Null()]),
  },
  { additionalProperties: false, $id: 'ArtifactRetention' },
);

export const RESTORE_OPERATION = 'revision.restore' as const;
export const RECOVER_OPERATION = 'artifact.recover' as const;

export const DirectPublishProvenanceSchema = Type.Object(
  {
    classification: Type.Literal('direct-publish'),
    observed: Type.Object(
      {
        actorId: Type.String({ minLength: 1, maxLength: 128 }),
        operation: Type.Literal(PUBLISH_OPERATION),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const RestoreProvenanceSchema = Type.Object(
  {
    classification: Type.Literal('restore'),
    observed: Type.Object(
      {
        actorId: Type.String({ minLength: 1, maxLength: 128 }),
        operation: Type.Literal(RESTORE_OPERATION),
      },
      { additionalProperties: false },
    ),
    source: Type.Object({ revisionId: OpaqueRevisionIdSchema }, { additionalProperties: false }),
  },
  { additionalProperties: false },
);

export const RevisionProvenanceSchema = Type.Union([
  DirectPublishProvenanceSchema,
  RestoreProvenanceSchema,
]);

const ArtifactRevisionCommon = {
  revisionId: OpaqueRevisionIdSchema,
  revisionNumber: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  contentHash: Type.String({ pattern: '^sha256:[a-f0-9]{64}$' }),
  createdAt: IsoInstantSchema,
  provenance: RevisionProvenanceSchema,
  publisherMetadata: Type.Record(
    Type.String({ minLength: 1, maxLength: PUBLISHER_METADATA_LIMITS.maxKeyLength }),
    Type.String({ maxLength: PUBLISHER_METADATA_LIMITS.maxValueLength }),
    { maxProperties: PUBLISHER_METADATA_LIMITS.maxKeys },
  ),
};

export const FileArtifactRevisionSchema = Type.Object(
  {
    ...ArtifactRevisionCommon,
    kind: Type.Literal('file'),
    originalFileName: Type.String({ minLength: 1, maxLength: 255 }),
    mediaType: Type.String({ minLength: 1, maxLength: 255 }),
    byteCount: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    fileCount: Type.Literal(1),
    paths: Type.Object(
      {
        revision: Type.String({ pattern: '^/api/v1/revisions/[^/]+$' }),
        content: Type.String({ pattern: '^/api/v1/revisions/[^/]+/content$' }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const FolderArtifactRevisionSchema = Type.Object(
  {
    ...ArtifactRevisionCommon,
    kind: Type.Literal('folder'),
    rootName: Type.String({ minLength: 1, maxLength: 255 }),
    byteCount: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    fileCount: Type.Integer({ minimum: 0, maximum: 1_000 }),
    paths: Type.Object(
      {
        revision: Type.String({ pattern: '^/api/v1/revisions/[^/]+$' }),
        tree: Type.String({ pattern: '^/api/v1/revisions/[^/]+/tree$' }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const LiveArtifactRevisionSchema = Type.Object(
  {
    ...ArtifactRevisionCommon,
    kind: Type.Literal('live'),
    rootName: Type.String({ minLength: 1, maxLength: 255 }),
    byteCount: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    fileCount: Type.Integer({ minimum: 0, maximum: 1_000 }),
    paths: Type.Object(
      { revision: Type.String({ pattern: '^/api/v1/revisions/[^/]+$' }) },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ArtifactRevisionSchema = Type.Union(
  [FileArtifactRevisionSchema, FolderArtifactRevisionSchema, LiveArtifactRevisionSchema],
  { $id: 'ArtifactRevision' },
);

export const ArtifactSchema = Type.Object(
  {
    apiVersion: Type.Literal('v1'),
    workspaceId: Type.String({ minLength: 1, maxLength: 128 }),
    artifactId: OpaqueArtifactIdSchema,
    kind: Type.Union([Type.Literal('file'), Type.Literal('folder'), Type.Literal('live')]),
    liveType: Type.Optional(LiveTypeSchema),
    name: ArtifactNameSchema,
    createdAt: IsoInstantSchema,
    updatedAt: IsoInstantSchema,
    retention: ArtifactRetentionSchema,
    latestRevision: ArtifactRevisionSchema,
    paths: Type.Object(
      {
        artifact: Type.String({ pattern: '^/api/v1/artifacts/[^/]+$' }),
        revisions: Type.String({ pattern: '^/api/v1/artifacts/[^/]+/revisions$' }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false, $id: 'Artifact' },
);

export const ArtifactPageSchema = Type.Object(
  {
    apiVersion: Type.Literal('v1'),
    items: Type.Array(ArtifactSchema, { maxItems: 100 }),
    nextCursor: CursorSchema,
  },
  { additionalProperties: false, $id: 'ArtifactPage' },
);

const LiveHistoryActorFields = {
  displayName: Type.Optional(Type.String()),
  kind: Type.Optional(Type.Union([Type.Literal('human'), Type.Literal('agent')])),
};

const LiveRevisionGroupSchema = Type.Object(
  {
    revisionId: OpaqueRevisionIdSchema,
    contributors: Type.Array(Type.String()),
    contributorDetails: Type.Optional(
      Type.Array(Type.Object({ actorId: Type.String(), ...LiveHistoryActorFields })),
    ),
    steps: Type.Array(
      Type.Object(
        {
          stepId: Type.String(),
          actorId: Type.String(),
          ...LiveHistoryActorFields,
          startedAt: IsoInstantSchema,
          endedAt: IsoInstantSchema,
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export type LiveRevisionGroup = Static<typeof LiveRevisionGroupSchema>;

export const ArtifactRevisionPageSchema = Type.Object(
  {
    apiVersion: Type.Literal('v1'),
    artifactId: OpaqueArtifactIdSchema,
    workspaceId: Type.String({ minLength: 1, maxLength: 128 }),
    items: Type.Array(ArtifactRevisionSchema, { maxItems: 100 }),
    liveGroups: Type.Optional(Type.Array(LiveRevisionGroupSchema, { maxItems: 100 })),
    nextCursor: CursorSchema,
  },
  { additionalProperties: false, $id: 'ArtifactRevisionPage' },
);

export const ArtifactDeletionResultSchema = Type.Object(
  {
    apiVersion: Type.Literal('v1'),
    workspaceId: Type.String({ minLength: 1, maxLength: 128 }),
    artifactId: OpaqueArtifactIdSchema,
    deletedAt: IsoInstantSchema,
    recoverableUntil: IsoInstantSchema,
    reason: Type.Union([Type.Literal('manual'), Type.Literal('retention')]),
    revokedShareCount: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  },
  { additionalProperties: false, $id: 'ArtifactDeletionResult' },
);

export const TrashedArtifactSchema = Type.Object(
  {
    apiVersion: Type.Literal('v1'),
    artifact: ArtifactSchema,
    deletedAt: IsoInstantSchema,
    purgeAt: IsoInstantSchema,
    reason: Type.Union([Type.Literal('manual'), Type.Literal('retention')]),
  },
  { additionalProperties: false, $id: 'TrashedArtifact' },
);

export const TrashPageSchema = Type.Object(
  {
    apiVersion: Type.Literal('v1'),
    items: Type.Array(TrashedArtifactSchema, { maxItems: 100 }),
    nextCursor: CursorSchema,
  },
  { additionalProperties: false, $id: 'TrashPage' },
);

export const ArtifactPermanentDeletionResultSchema = Type.Object(
  {
    apiVersion: Type.Literal('v1'),
    workspaceId: Type.String({ minLength: 1, maxLength: 128 }),
    artifactId: OpaqueArtifactIdSchema,
    status: Type.Literal('purged'),
  },
  { additionalProperties: false, $id: 'ArtifactPermanentDeletionResult' },
);

export const TrashEmptyResultSchema = Type.Object(
  {
    apiVersion: Type.Literal('v1'),
    workspaceId: Type.String({ minLength: 1, maxLength: 128 }),
    purgedArtifactCount: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  },
  { additionalProperties: false, $id: 'TrashEmptyResult' },
);

export const ArtifactRecoveryResultSchema = Type.Object(
  {
    apiVersion: Type.Literal('v1'),
    artifact: ArtifactSchema,
    recoveryShare: ShareCreateResultSchema,
  },
  { additionalProperties: false, $id: 'ArtifactRecoveryResult' },
);

const RestoreResultCommon = {
  apiVersion: Type.Literal('v1'),
  workspaceId: Type.String({ minLength: 1, maxLength: 128 }),
  artifactId: OpaqueArtifactIdSchema,
  revisionId: OpaqueRevisionIdSchema,
  revisionNumber: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  sourceRevisionId: OpaqueRevisionIdSchema,
  contentHash: Type.String({ pattern: '^sha256:[a-f0-9]{64}$' }),
  provenance: RestoreProvenanceSchema,
  requestId: Type.String({ minLength: 1, maxLength: 128 }),
  replayed: Type.Boolean(),
};

export const FileRestoreResultSchema = Type.Object(
  {
    ...RestoreResultCommon,
    kind: Type.Literal('file'),
    byteCount: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    fileCount: Type.Literal(1),
    paths: Type.Object(
      {
        artifact: Type.String({ pattern: '^/api/v1/artifacts/[^/]+$' }),
        revision: Type.String({ pattern: '^/api/v1/revisions/[^/]+$' }),
        content: Type.String({ pattern: '^/api/v1/revisions/[^/]+/content$' }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const FolderRestoreResultSchema = Type.Object(
  {
    ...RestoreResultCommon,
    kind: Type.Literal('folder'),
    byteCount: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    fileCount: Type.Integer({ minimum: 0, maximum: 1_000 }),
    paths: Type.Object(
      {
        artifact: Type.String({ pattern: '^/api/v1/artifacts/[^/]+$' }),
        revision: Type.String({ pattern: '^/api/v1/revisions/[^/]+$' }),
        tree: Type.String({ pattern: '^/api/v1/revisions/[^/]+/tree$' }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const RestoreResultSchema = Type.Union(
  [FileRestoreResultSchema, FolderRestoreResultSchema],
  { $id: 'RestoreResult' },
);

export type ArtifactRevision = Static<typeof ArtifactRevisionSchema>;
export type Artifact = Static<typeof ArtifactSchema>;
export type ArtifactPage = Static<typeof ArtifactPageSchema>;
export type ArtifactRevisionPage = Static<typeof ArtifactRevisionPageSchema>;
export type ArtifactDeletionResult = Static<typeof ArtifactDeletionResultSchema>;
export type ArtifactRetentionMode = Static<typeof ArtifactRetentionModeSchema>;
export type ArtifactRetention = Static<typeof ArtifactRetentionSchema>;
export type TrashedArtifact = Static<typeof TrashedArtifactSchema>;
export type TrashPage = Static<typeof TrashPageSchema>;
export type ArtifactPermanentDeletionResult = Static<typeof ArtifactPermanentDeletionResultSchema>;
export type TrashEmptyResult = Static<typeof TrashEmptyResultSchema>;
export type ArtifactRecoveryResult = Static<typeof ArtifactRecoveryResultSchema>;
export type RestoreResult = Static<typeof RestoreResultSchema>;

export function isArtifact(value: unknown): value is Artifact {
  return Check(ArtifactSchema, value);
}

export function isArtifactPage(value: unknown): value is ArtifactPage {
  return Check(ArtifactPageSchema, value);
}

export function isArtifactRevisionPage(value: unknown): value is ArtifactRevisionPage {
  return Check(ArtifactRevisionPageSchema, value);
}

export function isArtifactDeletionResult(value: unknown): value is ArtifactDeletionResult {
  return Check(ArtifactDeletionResultSchema, value);
}

export function isTrashedArtifact(value: unknown): value is TrashedArtifact {
  return Check(TrashedArtifactSchema, value);
}

export function isTrashPage(value: unknown): value is TrashPage {
  return Check(TrashPageSchema, value);
}

export function isArtifactPermanentDeletionResult(
  value: unknown,
): value is ArtifactPermanentDeletionResult {
  return Check(ArtifactPermanentDeletionResultSchema, value);
}

export function isTrashEmptyResult(value: unknown): value is TrashEmptyResult {
  return Check(TrashEmptyResultSchema, value);
}

export function isArtifactRecoveryResult(value: unknown): value is ArtifactRecoveryResult {
  return Check(ArtifactRecoveryResultSchema, value);
}

export function isRestoreResult(value: unknown): value is RestoreResult {
  return Check(RestoreResultSchema, value);
}
