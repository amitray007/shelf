import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  isLiveSlotStale,
  LIVE_LIMITS,
  type LiveSlotRow,
  type LiveSlotSetRequest,
  type LiveSlotStatus,
} from '@shelf/contracts';
import {
  ShelfCoreError,
  type ContentStore,
  type ContentReader,
  type LiveRepositories,
  type LiveSlotHead,
  type LiveSlotPayload,
  type LiveSlotRepository,
  type LiveSlotVersion,
  type SealedContent,
} from '@shelf/core';
import { Ajv, type ValidateFunction } from 'ajv';
import type { liveSlotCaptureLimiter } from './slot-captures.js';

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

export function slotStatus(
  { createdAt, slotName, staleAfter, version }: LiveSlotHead,
  now: number,
): LiveSlotStatus {
  const updatedAt = createdAt?.toISOString() ?? null;
  return {
    slotName,
    version,
    updatedAt,
    staleAfter,
    stale: isLiveSlotStale(updatedAt, staleAfter, now),
  };
}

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

function slotRequestHash(rows: LiveSlotRow[]): string {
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

export async function readLiveBytes(
  reader: ContentReader,
  content: SealedContent,
  signal: AbortSignal,
  unavailableMessage = 'The slot payload is unavailable.',
): Promise<Buffer> {
  const bytes = Buffer.alloc(content.byteCount);
  let offset = 0;
  const unavailable = () =>
    new ShelfCoreError('CONTENT_UNAVAILABLE', unavailableMessage, { retryable: true });
  for await (const chunk of await reader.read(content, { signal })) {
    signal.throwIfAborted();
    if (offset + chunk.byteLength > bytes.byteLength) throw unavailable();
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (offset !== bytes.byteLength) throw unavailable();
  return bytes;
}

export function captureSlotRows(
  version: LiveSlotVersion,
  reader: ContentReader,
  signal: AbortSignal,
): Promise<LiveSlotRow[] | Buffer> {
  return 'inlineRows' in version.payload
    ? Promise.resolve(version.payload.inlineRows)
    : readLiveBytes(reader, version.payload, signal);
}

export function parseSlotRows(rows: LiveSlotRow[] | Buffer): LiveSlotRow[] {
  return Buffer.isBuffer(rows) ? (JSON.parse(rows.toString('utf8')) as LiveSlotRow[]) : rows;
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
  } catch (error) {
    await store.discard(staged).catch(() => undefined);
    throw error;
  }
}

type SlotPushKey = Omit<Parameters<LiveSlotRepository['findSlotPush']>[0], 'requestHash'>;
interface SlotPushDependencies {
  repositories: LiveRepositories;
  contentReader: ContentReader;
  contentStore: ContentStore;
  captureSlots: ReturnType<typeof liveSlotCaptureLimiter>;
  writableEpoch(repositories: LiveRepositories): Promise<number>;
  reportCleanupError(error: unknown): void;
}

function pushConflict(message: string): never {
  throw new ShelfCoreError('LIVE_EDIT_CONFLICT', message, { retryable: false });
}

export async function pushLiveSlot(
  dependencies: SlotPushDependencies,
  key: SlotPushKey,
  rows: LiveSlotRow[],
  signal: AbortSignal,
) {
  const { repositories, contentStore, writableEpoch } = dependencies;
  const { artifactId } = key;
  const push = { ...key, requestHash: slotRequestHash(rows) };
  const plan = await repositories.transaction(artifactId, async (transaction) => {
    const old = await transaction.findSlotPush(push);
    if (old !== undefined)
      return {
        replay: old,
        staleAfter: (await transaction.getSlot(key))?.staleAfter ?? null,
      };
    const epoch = await writableEpoch(transaction);
    const slot = await transaction.getSlot(key);
    if (slot === undefined)
      throw invalidSlot('The slot has not been declared.', 'slot', 'is unknown');
    return { epoch, slot };
  });
  if (plan.replay !== undefined)
    return { version: plan.replay, replayed: true, staleAfter: plan.staleAfter };
  const { slot, epoch } = plan;

  const enforceRowCap = (count: number) => {
    if (count > Math.min(slot.rowCap, LIVE_LIMITS.maxSlotRowCap))
      throw invalidSlot('The slot row cap was exceeded.', 'rows', 'exceeds the slot row cap');
  };

  function captureAppendBase() {
    return repositories.withSlotRead(
      (snapshot) => snapshot.readSlotVersion(key),
      async (previous) => {
        if (previous === undefined) return undefined;
        enforceRowCap(previous.rowCount + rows.length);
        return {
          version: previous.version,
          rows: await captureSlotRows(previous, dependencies.contentReader, signal),
        };
      },
    );
  }

  async function attempt() {
    signal.throwIfAborted();
    const previous =
      slot.mode === 'append' ? await dependencies.captureSlots(captureAppendBase) : undefined;
    signal.throwIfAborted();
    const combined = previous === undefined ? rows : [...parseSlotRows(previous.rows), ...rows];
    enforceRowCap(combined.length);
    validateSlotRows(slot.schema, combined);
    const payload = await storeSlotPayload(contentStore, combined, signal);
    let mayHaveCommitted = false;
    try {
      return await repositories.transaction(artifactId, async (transaction) => {
        const old = await transaction.findSlotPush(push);
        if (old !== undefined)
          return {
            version: old,
            replayed: true,
            staleAfter: (await transaction.getSlot(key))?.staleAfter ?? null,
          };
        signal.throwIfAborted();
        if ((await writableEpoch(transaction)) !== epoch)
          pushConflict('The live artifact epoch changed.');
        if (!isDeepStrictEqual(await transaction.getSlot(key), slot))
          pushConflict('The slot declaration changed. Retry the push.');
        if (slot.mode === 'append') {
          const latest = await transaction.readSlotVersion(key);
          if (latest?.version !== previous?.version) return undefined;
        }
        const committed = await transaction.pushSlotVersion({
          ...push,
          payload,
          rowCount: combined.length,
        });
        mayHaveCommitted = !committed.replayed;
        return { ...committed, staleAfter: slot.staleAfter };
      });
    } finally {
      if (!mayHaveCommitted && 'contentId' in payload)
        await contentStore.deleteSealed?.(payload.contentId).catch(dependencies.reportCleanupError);
    }
  }

  for (let retries = 0; retries < 3; retries += 1) {
    const result = await attempt();
    if (result !== undefined) return result;
  }
  return pushConflict('The slot kept changing. Retry the push.');
}
