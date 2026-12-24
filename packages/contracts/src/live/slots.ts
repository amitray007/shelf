import { type Static, Type } from 'typebox';

import { LIVE_LIMITS } from './model.js';

export const LIVE_SLOT_NAME_PATTERN = '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$';
export const LiveSlotNameSchema = Type.String({ pattern: LIVE_SLOT_NAME_PATTERN });
export const LiveSlotModeSchema = Type.Union([Type.Literal('replace'), Type.Literal('append')]);
export const LiveSlotRowSchema = Type.Record(Type.String(), Type.Unknown());
export const LiveIdempotencyKeySchema = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: '\\S',
});

export const LIVE_SLOT_STALE_AFTER = { min: 60, max: 90 * 24 * 60 * 60 } as const;
export const LiveSlotStaleAfterSchema = Type.Union(
  [
    Type.Integer({ minimum: LIVE_SLOT_STALE_AFTER.min, maximum: LIVE_SLOT_STALE_AFTER.max }),
    Type.Null(),
  ],
  {
    description:
      'Seconds before data becomes stale. Omit to keep the current policy, or use null to clear it.',
  },
);

const declaration = {
  schema: Type.Record(Type.String(), Type.Unknown()),
  mode: LiveSlotModeSchema,
  rowCap: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: LIVE_LIMITS.maxSlotRowCap,
      description: `Maximum rows in one version. Omit to keep the current limit, or ${LIVE_LIMITS.defaultSlotRowCap} for a new slot.`,
    }),
  ),
  retainVersions: Type.Optional(
    Type.Integer({
      minimum: 1,
      description: `Versions to keep. Omit to keep the current limit, or ${LIVE_LIMITS.defaultSlotRetainVersions} for a new slot.`,
    }),
  ),
  staleAfter: Type.Optional(LiveSlotStaleAfterSchema),
};

export const LiveSlotSettingsSchema = Type.Object(declaration, { additionalProperties: false });
export const LiveSlotDeclarationSchema = Type.Object(
  { slotName: LiveSlotNameSchema, ...declaration },
  { additionalProperties: false },
);
export const LiveSlotPushRequestSchema = Type.Object(
  { rows: Type.Array(LiveSlotRowSchema), idempotencyKey: LiveIdempotencyKeySchema },
  { additionalProperties: false },
);

export const LiveSlotStatusSchema = Type.Object({
  slotName: LiveSlotNameSchema,
  version: Type.Union([Type.Integer(), Type.Null()]),
  updatedAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  staleAfter: LiveSlotStaleAfterSchema,
  stale: Type.Boolean(),
});

export const LiveSlotReadResultSchema = Type.Object({
  ...LiveSlotStatusSchema.properties,
  createdAt: LiveSlotStatusSchema.properties.updatedAt,
  fields: Type.Array(Type.String()),
  rows: Type.Array(LiveSlotRowSchema),
});

export type LiveSlotStatus = Static<typeof LiveSlotStatusSchema>;
export type LiveSlotReadResult = Static<typeof LiveSlotReadResultSchema>;

export interface LiveSealedSlotEntry {
  slotName: string;
  path: string;
  version: number;
  createdAt?: string;
}

export function isLiveSlotStale(updatedAt: string | null, staleAfter: number | null, now: number) {
  return (
    updatedAt !== null && staleAfter !== null && now - Date.parse(updatedAt) > staleAfter * 1_000
  );
}

export type LiveSlotMode = Static<typeof LiveSlotModeSchema>;
export type LiveSlotRow = Static<typeof LiveSlotRowSchema>;
export type LiveSlotDeclaration = Static<typeof LiveSlotDeclarationSchema>;
export type LiveSlotPushRequest = Static<typeof LiveSlotPushRequestSchema>;
