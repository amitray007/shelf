import { type LiveDataOperation, LiveDataOperationSchema } from '@shelf/contracts';
import type { LiveSlotRepository } from '@shelf/core';
import {
  applyDataOperation,
  dataMaps,
  dataTileProblem,
  slotFields,
  validDataPosition,
  validTileId,
} from '@shelf/core/live/data';
import type { YjsAgentStep } from '@shelf/core/live/yjs';
import { Ajv } from 'ajv';
import { Check } from 'typebox/value';
import vegaLiteSchema from 'vega-lite/vega-lite-schema.json' with { type: 'json' };
import * as Y from 'yjs';

import type { YjsAgentSessionInput } from '../engines/yjs/agent.js';
import { invalidSlot } from '../slots.js';

const validateSpec = new Ajv({
  strict: false,
  ownProperties: true,
  validateFormats: false,
}).compile(vegaLiteSchema);

type SlotReader = Pick<LiveSlotRepository, 'getSlot'>;

function reject(field: string, reason: string): never {
  throw invalidSlot('The dashboard edit is invalid.', field, reason);
}

export async function validateDataTile(
  tile: Record<string, unknown>,
  artifactId: string,
  repository: SlotReader,
): Promise<void> {
  const slot =
    typeof tile.slot === 'string'
      ? await repository.getSlot({ artifactId, slotName: tile.slot })
      : undefined;
  if (slot === undefined) reject('slot', 'must reference a declared slot');
  const issue = dataTileProblem(tile, slotFields(slot.schema));
  if (issue !== undefined) reject('tile', issue);
  if (
    tile.type === 'chart' &&
    !validateSpec({ ...(tile.spec as Record<string, unknown>), data: { name: 'slot' } })
  ) {
    reject('tile/spec', 'must match the Vega-Lite JSON Schema');
  }
}

export function planDataOperations(operations: readonly unknown[]): YjsAgentStep[] {
  return operations.map((operation) => {
    if (!Check(LiveDataOperationSchema, operation))
      reject('operations', 'contains an unknown data operation');
    const edit = operation as LiveDataOperation;
    const ids = edit.op === 'setLayout' ? Object.keys(edit.layout) : [edit.tileId];
    if (ids.some((id) => !validTileId(id))) reject('tileId', 'must be a valid tile ID');
    if (edit.op === 'setLayout' && !Object.values(edit.layout).every(validDataPosition)) {
      reject('layout', 'must contain valid grid positions');
    }
    return {
      matches: (doc) => edit.op !== 'setLayout' || ids.every((id) => dataMaps(doc).tiles.has(id)),
      apply: (doc) => applyDataOperation(doc, edit),
    };
  });
}

type RunAgentSession = (
  input: YjsAgentSessionInput,
) => Promise<import('@shelf/core').LiveEditOperation>;

export function runDataOperations(
  runAgentSession: RunAgentSession,
  input: Omit<YjsAgentSessionInput, 'steps'>,
  operations: readonly unknown[],
) {
  return runAgentSession({ ...input, steps: planDataOperations(operations) });
}

export async function validateDataUpdate(
  document: Y.Doc,
  update: Uint8Array,
  artifactId: string,
  repository: SlotReader,
): Promise<void> {
  const candidate = new Y.Doc();
  try {
    Y.applyUpdate(candidate, Y.encodeStateAsUpdate(document));
    const before = dataMaps(candidate);
    const changed = new Set<string>();
    before.tiles.observe((event) => {
      for (const id of event.keysChanged) changed.add(id);
    });
    Y.applyUpdate(candidate, update);
    for (const key of candidate.share.keys()) {
      if (key !== 'tiles' && key !== 'layout') reject('state', 'contains an unknown dashboard map');
    }
    for (const [id, position] of before.layout) {
      if (!validTileId(id) || !validDataPosition(position))
        reject('layout', 'contains an invalid position');
    }
    if (before.tiles.size > 100 || before.layout.size > 100)
      reject('state', 'supports up to 100 tiles');
    for (const id of changed) {
      if (!validTileId(id)) reject('tileId', 'must be a valid tile ID');
      const tile: unknown = before.tiles.get(id);
      if (tile === undefined) continue;
      if (
        typeof tile !== 'object' ||
        tile === null ||
        Array.isArray(tile) ||
        tile instanceof Y.AbstractType
      ) {
        reject('tile', 'must be a JSON object');
      }
      await validateDataTile(tile as Record<string, unknown>, artifactId, repository);
    }
  } finally {
    candidate.destroy();
  }
}
