import type { beforeHandleAwarenessPayload } from '@hocuspocus/server';
import type { LiveTicketClaims } from '@shelf/core';

import type { AgentPeer } from './agent.js';

export interface PresencePeer {
  claims: LiveTicketClaims;
  name: string;
  agent?: AgentPeer | undefined;
  awarenessId?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function relativeId(value: unknown) {
  if (!isRecord(value)) return null;
  const { client, clock } = value;
  if (typeof client !== 'number' || typeof clock !== 'number') return null;
  if (!Number.isSafeInteger(client) || !Number.isSafeInteger(clock) || client < 0 || clock < 0)
    return null;
  return { client, clock };
}

function relativePosition(value: unknown) {
  if (!isRecord(value)) return undefined;
  const type = relativeId(value.type);
  const tname = typeof value.tname === 'string' && value.tname.length <= 128 ? value.tname : null;
  if (type === null && tname === null) return undefined;
  return { type, tname, item: relativeId(value.item), assoc: value.assoc === -1 ? -1 : 0 };
}

function cursorPosition(value: unknown) {
  if (!isRecord(value)) return undefined;
  const anchor = relativePosition(value.anchor);
  const head = relativePosition(value.head);
  return anchor !== undefined && head !== undefined ? { anchor, head } : undefined;
}

export function stampYjsAwareness(
  { states, removedClients, context }: beforeHandleAwarenessPayload<PresencePeer>,
  owners: Map<number, PresencePeer> | undefined,
): void {
  if (context?.claims.permission !== 'edit' || owners === undefined) {
    states.clear();
    removedClients.clear();
    return;
  }

  if (context.awarenessId === undefined && states.size === 1) {
    const id = states.keys().next().value;
    if (id !== undefined && !owners.has(id)) {
      owners.set(id, context);
      context.awarenessId = id;
    }
  }
  for (const id of removedClients) {
    if (id !== context.awarenessId) removedClients.delete(id);
  }
  for (const [id, state] of states) {
    if (id !== context.awarenessId) {
      states.delete(id);
      continue;
    }
    const kind = context.claims.authority.kind === 'access-credential' ? 'agent' : 'human';
    const name = context.name;
    const status = context.agent?.input.status.slice(0, 128);
    const cursor = cursorPosition(state.cursor);
    states.set(id, { kind, name, status, cursor, user: { kind, name, status } });
  }
}
