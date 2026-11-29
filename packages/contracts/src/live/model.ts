import { type Static, Type } from 'typebox';

export const LIVE_EDIT_OPERATION = 'live.edit' as const;
export const LIVE_PUSH_OPERATION = 'live.push' as const;

export const LiveTypeSchema = Type.Union([
  Type.Literal('doc'),
  Type.Literal('sheet'),
  Type.Literal('slides'),
  Type.Literal('data'),
  Type.Literal('board'),
]);
export const LiveEditModeSchema = Type.Union([Type.Literal('open'), Type.Literal('locked')]);

export type LiveType = Static<typeof LiveTypeSchema>;
export type LiveEditMode = Static<typeof LiveEditModeSchema>;

export const LIVE_LIMITS = {
  stateBytes: 10 * 1024 * 1024,
  inlineSlotBytes: 256 * 1024,
  defaultSlotRowCap: 10_000,
  defaultSlotRetainVersions: 50,
  authorizedConnections: 50,
} as const;
