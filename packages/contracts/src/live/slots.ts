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

const declaration = {
  schema: Type.Record(Type.String(), Type.Unknown()),
  mode: LiveSlotModeSchema,
  rowCap: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: LIVE_LIMITS.maxSlotRowCap,
      default: LIVE_LIMITS.defaultSlotRowCap,
    }),
  ),
  retainVersions: Type.Optional(
    Type.Integer({ minimum: 1, default: LIVE_LIMITS.defaultSlotRetainVersions }),
  ),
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

export type LiveSlotMode = Static<typeof LiveSlotModeSchema>;
export type LiveSlotRow = Static<typeof LiveSlotRowSchema>;
export type LiveSlotDeclaration = Static<typeof LiveSlotDeclarationSchema>;
export type LiveSlotPushRequest = Static<typeof LiveSlotPushRequestSchema>;
