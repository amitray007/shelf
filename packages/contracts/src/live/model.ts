import { type Static, Type } from 'typebox';

import { FOLDER_LIMITS } from '../folder-tree.js';

export const LIVE_SNAPSHOT_FILES = {
  content: 'content.json',
  state: 'state.bin',
  slots: 'slots.json',
} as const;

export const LIVE_SNAPSHOT_PAYLOAD_FILE_LIMIT =
  FOLDER_LIMITS.maxFiles - Object.keys(LIVE_SNAPSHOT_FILES).length;

/** Maximum aggregate JSON bytes materialized for sheet bindings or export slots. */
export const LIVE_PROJECTION_BYTES = 32 * 1024 * 1024;

export const LIVE_TREE_LIMITS = { depth: 64, nodes: 100_000 } as const;

export const LIVE_YJS_UPDATE_REJECTED = 4002;
export const LIVE_YJS_SAVE_IDS_HEADER = 'Shelf-Yjs-Save-Ids';
export const LIVE_YJS_SAVE_ID_TRAILER = 0x53;
export const LIVE_WS_MESSAGE_TOO_LARGE = 1009;
export const LIVE_UPDATE_TOO_LARGE_NOTICE = 'The edit exceeds 1 MiB. Paste a smaller section.';

/** Total UTF-8 bytes of evaluated cell strings in JSON, including quotes and escapes. */
export const LIVE_SHEET_RESULT_BYTES = 32 * 1024 * 1024;
export const LIVE_XLSX_EXPORT_BYTES = 32 * 1024 * 1024;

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
  maxSlotRowCap: 100_000,
  defaultSlotRetainVersions: 50,
  authorizedConnections: 50,
} as const;
