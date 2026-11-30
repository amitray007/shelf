import {
  LiveBoardOperationSchema,
  LiveDataOperationSchema,
  LiveDocOperationSchema,
  LiveSheetOperationSchema,
  LiveSlidesOperationSchema,
  type LiveEditRequest,
} from '@shelf/contracts';
import { Type } from 'typebox';

const operationSchemas = [
  LiveDocOperationSchema,
  LiveSlidesOperationSchema,
  LiveDataOperationSchema,
  LiveBoardOperationSchema,
  LiveSheetOperationSchema,
];

const fields: Record<string, string> = {
  op: 'Operation name.',
  blockId: 'Stable block ID. Supply a new ID for an insert.',
  afterBlockId: 'Place after this block ID. Use null to place first.',
  block: 'ProseMirror block JSON.',
  search: 'Text to match inside the block. Only the first match is replaced.',
  replacement: 'Replacement text. An empty string removes the match.',
  slideId: 'Stable slide ID. Supply a new ID when adding a slide.',
  afterSlideId: 'Place after this slide ID. Use null to place first.',
  slide: 'Slide layout and ProseMirror block content. An update can supply either field.',
  tileId: 'Stable dashboard tile ID.',
  tile: 'Dashboard tile configuration, including its type.',
  layout: 'Grid positions keyed by tile ID, with x, y, w and h.',
  shapes:
    'List of shapeId and shape objects. Create fills missing tldraw props. Update merges changed props. Supply props.text or props.richText for labels.',
  shapeIds: 'Stable IDs of the shapes to delete.',
  connectorId: 'New stable ID for the connector.',
  fromShapeId: 'Stable ID of the source shape.',
  toShapeId: 'Stable ID of the target shape.',
  cells: 'List of cell (A1 address), input (value or formula) and optional format fields.',
  before: 'A1 address identifying the first affected row or column.',
  count: 'Number of rows or columns.',
  start: 'Upper-left A1 address of the bound range.',
  end: 'Lower-right A1 address of the bound range.',
  slot: 'Declared data slot name.',
  fields: 'Slot field names in the order of the bound columns.',
};

type Operation = LiveEditRequest['operations'][number];

const examples = {
  insertBlock: {
    op: 'insertBlock',
    blockId: 'intro',
    afterBlockId: null,
    block: { type: 'paragraph' },
  },
  replaceBlock: { op: 'replaceBlock', blockId: 'intro', block: { type: 'paragraph' } },
  deleteBlock: { op: 'deleteBlock', blockId: 'intro' },
  replaceText: { op: 'replaceText', blockId: 'intro', search: 'draft', replacement: 'final' },
  addSlide: { op: 'addSlide', slideId: 'opening', afterSlideId: null, slide: { layout: 'title' } },
  updateSlide: { op: 'updateSlide', slideId: 'opening', slide: { layout: 'section' } },
  moveSlide: { op: 'moveSlide', slideId: 'opening', afterSlideId: 'agenda' },
  deleteSlide: { op: 'deleteSlide', slideId: 'opening' },
  upsertTile: {
    op: 'upsertTile',
    tileId: 'sales',
    tile: { type: 'kpi', title: 'Sales', slot: 'revenue', field: 'amount', aggregate: 'sum' },
  },
  deleteTile: { op: 'deleteTile', tileId: 'sales' },
  setLayout: { op: 'setLayout', layout: { sales: { x: 0, y: 0, w: 4, h: 2 } } },
  createShapes: {
    op: 'createShapes',
    shapes: [
      {
        shapeId: 'box',
        shape: { type: 'geo', x: 0, y: 0, props: { w: 220, h: 120, text: 'Review' } },
      },
      { shapeId: 'note', shape: { type: 'note', x: 280, y: 0, props: { text: 'Next step' } } },
    ],
  },
  updateShapes: {
    op: 'updateShapes',
    shapes: [{ shapeId: 'box', shape: { props: { text: 'Ready for review' } } }],
  },
  deleteShapes: { op: 'deleteShapes', shapeIds: ['box'] },
  connect: { op: 'connect', connectorId: 'arrow', fromShapeId: 'box', toShapeId: 'note' },
  setCells: { op: 'setCells', cells: [{ cell: 'B2', input: '=A1*2' }] },
  insertRows: { op: 'insertRows', before: 'A3', count: 2 },
  insertColumns: { op: 'insertColumns', before: 'C1', count: 1 },
  bindRange: {
    op: 'bindRange',
    start: 'A1',
    end: 'B10',
    slot: 'revenue',
    fields: ['date', 'amount'],
  },
  unbindRange: { op: 'unbindRange', start: 'A1' },
  deleteRows: { op: 'deleteRows', before: 'A3', count: 2 },
  deleteColumns: { op: 'deleteColumns', before: 'C1', count: 1 },
} satisfies { [Name in Operation['op']]: Extract<Operation, { op: Name }> };

export const operationsDescription = [
  'Apply operations of the selected liveType and wait for commit. Sheet row and column deletion is reserved and currently rejected by the API.',
  ...Object.values(examples).map((example) => JSON.stringify(example)),
].join('\n');

export const McpLiveOperationSchema = Type.Union(
  operationSchemas.flatMap(({ anyOf }) =>
    anyOf.map((operation) => ({
      ...operation,
      properties: Object.fromEntries(
        Object.entries(operation.properties).map(([field, schema]) => [
          field,
          { ...schema, description: fields[field] },
        ]),
      ),
    })),
  ),
);
