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

export const LiveDataOperationSchema = Type.Union([
  operation('upsertTile', { tileId: StableId, tile: Payload }),
  operation('deleteTile', { tileId: StableId }),
  operation('setLayout', { layout: Type.Record(StableId, Payload) }),
]);

const Shapes = Type.Array(
  Type.Object({ shapeId: StableId, shape: Payload }, { additionalProperties: false }),
  { minItems: 1 },
);

export const LiveBoardOperationSchema = Type.Union([
  operation('createShapes', { shapes: Shapes }),
  operation('updateShapes', { shapes: Shapes }),
  operation('deleteShapes', { shapeIds: Type.Array(StableId, { minItems: 1, uniqueItems: true }) }),
  operation('connect', { connectorId: StableId, fromShapeId: StableId, toShapeId: StableId }),
]);

export type LiveDocOperation = Static<typeof LiveDocOperationSchema>;
export type LiveSlidesOperation = Static<typeof LiveSlidesOperationSchema>;
export type LiveDataOperation = Static<typeof LiveDataOperationSchema>;
export type LiveBoardOperation = Static<typeof LiveBoardOperationSchema>;
