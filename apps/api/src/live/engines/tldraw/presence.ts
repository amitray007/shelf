import type { LiveAgentClaim, LiveTicketClaims } from '@shelf/core';
import type { TLRecordAuthorizer } from '@tldraw/sync-core';
import { createUserId, InstancePresenceRecordType, type TLUser } from '@tldraw/tlschema';

const { color: presenceColor } = InstancePresenceRecordType.createDefaultProperties();

export interface BoardPeer {
  actorId?: string;
  name?: string;
  kind?: 'human' | 'agent';
  writable: boolean;
  requiresOpen?: boolean;
  agent?: LiveAgentClaim;
}

export function boardPeer(claims: LiveTicketClaims): BoardPeer {
  const { authority } = claims;
  if (
    claims.permission === 'edit' &&
    authority.kind === 'access-credential' &&
    claims.agent?.actorId === authority.actorId
  ) {
    return {
      actorId: authority.actorId,
      name: claims.agent.name,
      kind: 'agent',
      writable: false,
      agent: claims.agent,
    };
  }
  if (claims.permission !== 'edit' || !('actorId' in authority)) return { writable: false };
  const kind = authority.kind === 'access-credential' ? 'agent' : 'human';
  return {
    actorId: authority.actorId,
    name: authority.displayName ?? (kind === 'agent' ? 'Agent' : 'Collaborator'),
    kind,
    writable: true,
    requiresOpen: authority.kind === 'human-session',
  };
}

export interface BoardPush {
  type: 'push';
  diff?: unknown;
  presence?: [string, Record<string, unknown>];
}

export function sanitizePresence(message: BoardPush, peer: BoardPeer): void {
  if ((!peer.writable && peer.agent === undefined) || peer.actorId === undefined) {
    delete message.presence;
    return;
  }
  const presence = message.presence;
  if (!Array.isArray(presence) || presence[1] === null || typeof presence[1] !== 'object') {
    delete message.presence;
    return;
  }
  const identity = {
    userId: createUserId(peer.actorId),
    userName: peer.name,
    color: presenceColor,
    meta: peer.kind === 'agent' ? { kind: 'agent' } : {},
    ...(peer.agent === undefined ? { chatMessage: '' } : {}),
  };
  if (presence[0] === 'put') {
    presence[1] = { ...presence[1], ...identity };
  } else if (presence[0] === 'patch') {
    presence[1] = {
      ...presence[1],
      ...Object.fromEntries(Object.entries(identity).map(([key, value]) => [key, ['put', value]])),
    };
  } else {
    delete message.presence;
  }
}

export const authorizeBoardUser: TLRecordAuthorizer<TLUser, BoardPeer> = ({
  session: { meta: peer },
  next,
  prev,
  type,
}) => {
  const record = next ?? prev;
  if (
    !peer.writable ||
    peer.actorId === undefined ||
    peer.name === undefined ||
    record.id !== createUserId(peer.actorId)
  )
    return null;
  if (type === 'create') return { ...record, name: peer.name, imageUrl: '', meta: {} };
  if (record.name !== peer.name || record.imageUrl !== '' || Object.keys(record.meta).length > 0)
    return null;
  return record;
};
