import { createHash } from 'node:crypto';
import { LIVE_LIMITS, type LiveSlotRow, type LiveSlotSetRequest } from '@shelf/contracts';
import {
  ShelfCoreError,
  type ContentStore,
  type ContentReader,
  type LiveSlotPayload,
  type LiveSlotVersion,
  type SealedContent,
} from '@shelf/core';
import { Ajv, type ValidateFunction } from 'ajv';

const schemaValidator = new Ajv({ addUsedSchema: false, ownProperties: true });
const MAX_CACHED_SCHEMAS = 128;
const MAX_SCHEMA_NODES = 512;
const MAX_SCHEMA_DEPTH = 16;
const compiledSchemas = new Map<string, ValidateFunction>();
const slotSchemaKeywords = new Set([
  'type',
  'title',
  'description',
  'default',
  'properties',
  'required',
  'additionalProperties',
  'minProperties',
  'maxProperties',
  'items',
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'enum',
  'const',
]);
export const MAX_SLOT_BYTES = LIVE_LIMITS.stateBytes;

export function invalidSlot(message: string, field: string, reason: string): ShelfCoreError {
  return new ShelfCoreError('INVALID_REQUEST', message, {
    retryable: false,
    details: [{ field, reason }],
  });
}

function checkSlotSchema(schema: Record<string, unknown>): void {
  let nodes = 0;
  function visit(node: unknown, depth: number): void {
    if (++nodes > MAX_SCHEMA_NODES || depth > MAX_SCHEMA_DEPTH)
      throw new Error('Slot schema is too complex.');
    if (typeof node === 'boolean') return;
    if (node === null || typeof node !== 'object' || Array.isArray(node))
      throw new Error('Expected a slot subschema.');
    for (const [keyword, value] of Object.entries(node)) {
      if (!slotSchemaKeywords.has(keyword)) throw new Error('Unsupported slot schema keyword.');
      if (keyword === 'properties') {
        if (value === null || typeof value !== 'object' || Array.isArray(value))
          throw new Error('Expected slot schema properties.');
        for (const property of Object.values(value)) visit(property, depth + 1);
      }
      if (keyword === 'items' || keyword === 'additionalProperties') visit(value, depth + 1);
    }
  }
  visit(schema, 0);
}

function compileSlotSchema(schema: Record<string, unknown>) {
  try {
    const hash = digest(JSON.stringify(schema, sortedJson));
    const cached = compiledSchemas.get(hash);
    if (cached !== undefined) return cached;
    checkSlotSchema(schema);
    let validate: ValidateFunction;
    try {
      validate = schemaValidator.compile(schema);
    } finally {
      schemaValidator.removeSchema(schema);
    }
    if (compiledSchemas.size >= MAX_CACHED_SCHEMAS) {
      const oldest = compiledSchemas.keys().next().value;
      if (oldest !== undefined) compiledSchemas.delete(oldest);
    }
    compiledSchemas.set(hash, validate);
    return validate;
  } catch {
    throw invalidSlot('The slot schema is invalid.', 'schema', 'must be a supported JSON Schema');
  }
}

export function validateSlotSettings(slot: LiveSlotSetRequest): void {
  for (const field of ['rowCap', 'retainVersions'] as const) {
    if ((slot[field] ?? 0) > 2_147_483_647) {
      throw invalidSlot('The slot limit is too large.', field, 'must fit in a 32-bit integer');
    }
  }
  compileSlotSchema(slot.schema);
}

export function validateSlotRows(schema: Record<string, unknown>, rows: LiveSlotRow[]): void {
  const validate = compileSlotSchema(schema);
  for (const [index, row] of rows.entries()) {
    if (validate(row)) continue;
    const issue = validate.errors?.[0];
    const field = `rows/${index}${issue?.instancePath ?? ''}`;
    const missing = issue?.params.missingProperty;
    throw invalidSlot(
      'The rows do not match the slot schema.',
      typeof missing === 'string' ? `${field}/${missing}` : field,
      issue?.message ?? 'does not match the schema',
    );
  }
}

function sortedJson(_key: string, value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function slotRequestHash(rows: LiveSlotRow[]): string {
  return digest(JSON.stringify(rows, sortedJson));
}

function digest(data: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

export async function readLiveJson<T>(
  store: ContentReader,
  content: SealedContent,
  signal: AbortSignal,
): Promise<T> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of await store.read(content, { signal })) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
}

export function readSlotRows(
  version: LiveSlotVersion,
  dependencies: { contentReader: ContentReader },
  signal: AbortSignal,
): Promise<LiveSlotRow[]> {
  return 'inlineRows' in version.payload
    ? Promise.resolve(version.payload.inlineRows)
    : readLiveJson(dependencies.contentReader, version.payload, signal);
}

export function slotPayloadBytes(payload: LiveSlotPayload): number {
  return 'inlineRows' in payload
    ? Buffer.byteLength(JSON.stringify(payload.inlineRows))
    : payload.byteCount;
}

export async function storeSlotPayload(
  store: ContentStore,
  rows: LiveSlotRow[],
  signal: AbortSignal,
) {
  const bytes = Buffer.from(JSON.stringify(rows));
  if (bytes.length > MAX_SLOT_BYTES) {
    throw invalidSlot('The slot payload is too large.', 'rows', 'exceeds 10 MiB');
  }
  if (bytes.length <= LIVE_LIMITS.inlineSlotBytes) return { inlineRows: rows };
  const staged = await store.stage(
    (async function* () {
      yield bytes;
    })(),
    { signal },
  );
  try {
    return await store.seal(staged, { byteCount: bytes.length, contentHash: digest(bytes) });
  } finally {
    await store.discard(staged);
  }
}
