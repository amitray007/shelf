import { createHash } from 'node:crypto';
import { LIVE_LIMITS, type LiveSlotRow, type LiveSlotSetRequest } from '@shelf/contracts';
import { ShelfCoreError, type ContentStore } from '@shelf/core';
import { Ajv } from 'ajv';

const schemaValidator = new Ajv({ addUsedSchema: false, ownProperties: true });
export const MAX_SLOT_BYTES = LIVE_LIMITS.stateBytes;

export function invalidSlot(message: string, field: string, reason: string): ShelfCoreError {
  return new ShelfCoreError('INVALID_REQUEST', message, {
    retryable: false,
    details: [{ field, reason }],
  });
}

function compileSlotSchema(schema: Record<string, unknown>) {
  try {
    const validate = schemaValidator.compile(schema);
    if ('$async' in validate) throw new Error('Async schemas are unsupported.');
    return validate;
  } catch {
    throw invalidSlot('The slot schema is invalid.', 'schema', 'must be a supported JSON Schema');
  } finally {
    schemaValidator.removeSchema(schema);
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
