const marks = new Set(['arc', 'area', 'bar', 'line', 'point', 'rect', 'tick', 'circle', 'square']);
const channels = new Set([
  'x',
  'y',
  'color',
  'size',
  'shape',
  'opacity',
  'theta',
  'row',
  'column',
  'tooltip',
]);
const fieldTypes = new Set(['nominal', 'ordinal', 'quantitative', 'temporal']);

export function slideRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function chartRecord(value: unknown): Record<string, unknown> | undefined {
  const record = slideRecord(value);
  if (record === undefined) return;
  const prototype: unknown = Object.getPrototypeOf(record);
  return prototype === null || prototype === Object.prototype ? record : undefined;
}

function fieldEncoding(value: unknown, fields: ReadonlySet<string> | undefined): boolean {
  const encoding = chartRecord(value);
  return (
    encoding !== undefined &&
    Object.keys(encoding).every((key) => ['field', 'type', 'title'].includes(key)) &&
    typeof encoding.field === 'string' &&
    (fields === undefined || fields.has(encoding.field)) &&
    !/[.[\]\\]/u.test(encoding.field) &&
    typeof encoding.type === 'string' &&
    fieldTypes.has(encoding.type) &&
    (encoding.title === undefined || typeof encoding.title === 'string')
  );
}

/** Embed a single view whose data comes only from the referenced Shelf slot. */
export function validateSlotChart(spec: unknown, fields?: ReadonlySet<string>): boolean {
  const view = chartRecord(spec);
  const encoding = chartRecord(view?.encoding);
  return (
    view !== undefined &&
    Object.keys(view).every((key) => ['mark', 'encoding', 'title'].includes(key)) &&
    typeof view.mark === 'string' &&
    marks.has(view.mark) &&
    (view.title === undefined || typeof view.title === 'string') &&
    encoding !== undefined &&
    Object.keys(encoding).length > 0 &&
    Object.entries(encoding).every(
      ([channel, value]) =>
        channels.has(channel) &&
        (channel === 'tooltip' && Array.isArray(value)
          ? value.every((item) => fieldEncoding(item, fields))
          : fieldEncoding(value, fields)),
    )
  );
}

export { validateSlotChart as validateSlideChart };

export function slideChartSlots(blocks: readonly unknown[]): string[] {
  return blocks.flatMap((block) => {
    const node = slideRecord(block);
    const attrs = slideRecord(node?.attrs);
    if (node?.type === 'chart' && typeof attrs?.slot === 'string') return [attrs.slot];
    return Array.isArray(node?.content) ? slideChartSlots(node.content) : [];
  });
}
