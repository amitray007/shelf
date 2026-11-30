import { type Static, type TProperties, Type } from 'typebox';

const StableId = Type.String({ minLength: 1, maxLength: 128 });
const AfterId = Type.Union([StableId, Type.Null()]);
const Payload = Type.Record(Type.String(), Type.Unknown());

function operation<Name extends string, Fields extends TProperties>(op: Name, fields: Fields) {
  return Type.Object({ op: Type.Literal(op), ...fields }, { additionalProperties: false });
}

export const LiveDocOperationSchema = Type.Union([
  operation('insertBlock', { blockId: StableId, afterBlockId: AfterId, block: Payload }),
  operation('replaceBlock', { blockId: StableId, block: Payload }),
  operation('deleteBlock', { blockId: StableId }),
  operation('replaceText', {
    blockId: StableId,
    search: Type.String({ minLength: 1 }),
    replacement: Type.String(),
  }),
]);

export const LiveSlidesOperationSchema = Type.Union([
  operation('addSlide', { slideId: StableId, afterSlideId: AfterId, slide: Payload }),
  operation('updateSlide', { slideId: StableId, slide: Payload }),
  operation('moveSlide', { slideId: StableId, afterSlideId: AfterId }),
  operation('deleteSlide', { slideId: StableId }),
]);

const sheetRef = Type.String({ pattern: '^[A-Za-z]{1,3}[1-9][0-9]{0,5}$' });
export const LiveSheetOperationSchema = Type.Union([
  operation('setCells', {
    cells: Type.Array(
      Type.Object(
        {
          cell: sheetRef,
          input: Type.String({ maxLength: 32767 }),
          format: Type.Optional(Type.String({ maxLength: 255 })),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 20000 },
    ),
  }),
  operation('insertRows', { before: sheetRef, count: Type.Integer({ minimum: 1, maximum: 1000 }) }),
  operation('insertColumns', {
    before: sheetRef,
    count: Type.Integer({ minimum: 1, maximum: 512 }),
  }),
  operation('bindRange', {
    start: sheetRef,
    end: sheetRef,
    slot: StableId,
    fields: Type.Array(StableId, { minItems: 1, maxItems: 512 }),
  }),
  operation('unbindRange', { start: sheetRef }),
  operation('deleteRows', { before: sheetRef, count: Type.Integer({ minimum: 1 }) }),
  operation('deleteColumns', { before: sheetRef, count: Type.Integer({ minimum: 1 }) }),
]);
export type LiveSheetOperation = Static<typeof LiveSheetOperationSchema>;

export const LiveDataOperationSchema = Type.Union([
  operation('upsertTile', { tileId: StableId, tile: Payload }),
  operation('deleteTile', { tileId: StableId }),
  operation('setLayout', { layout: Type.Record(StableId, Payload) }),
]);

export const LIVE_BOARD_EDIT_LIMIT = 500;

const Shapes = Type.Array(
  Type.Object({ shapeId: StableId, shape: Payload }, { additionalProperties: false }),
  { minItems: 1, maxItems: LIVE_BOARD_EDIT_LIMIT },
);

export const LiveBoardOperationSchema = Type.Union([
  operation('createShapes', { shapes: Shapes }),
  operation('updateShapes', { shapes: Shapes }),
  operation('deleteShapes', {
    shapeIds: Type.Array(StableId, {
      minItems: 1,
      maxItems: LIVE_BOARD_EDIT_LIMIT,
      uniqueItems: true,
    }),
  }),
  operation('connect', { connectorId: StableId, fromShapeId: StableId, toShapeId: StableId }),
]);

export type LiveDocOperation = Static<typeof LiveDocOperationSchema>;
export type LiveSlidesOperation = Static<typeof LiveSlidesOperationSchema>;
export type LiveDataOperation = Static<typeof LiveDataOperationSchema>;
export type LiveBoardOperation = Static<typeof LiveBoardOperationSchema>;
