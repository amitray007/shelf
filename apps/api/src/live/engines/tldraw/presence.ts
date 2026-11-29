import type { LiveTicketClaims } from '@shelf/core';
import type { TLRecordAuthorizer } from '@tldraw/sync-core';
import { createUserId, type TLUser } from '@tldraw/tlschema';

export interface BoardPeer {
  actorId?: string;
  writable: boolean;
}

export function boardPeer(claims: LiveTicketClaims): BoardPeer {
  const { authority } = claims;
  return claims.permission === 'edit' && 'actorId' in authority
    ? { actorId: authority.actorId, writable: true }
    : { writable: false };
}

export interface BoardPush {
  type: 'push';
  diff?: unknown;
  presence?: [string, Record<string, unknown>];
}

export function sanitizePresence(message: BoardPush, peer: BoardPeer): void {
  if (!peer.writable || peer.actorId === undefined) {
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
    userName: peer.actorId,
    meta: {},
    chatMessage: '',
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
  if (!peer.writable || peer.actorId === undefined || record.id !== createUserId(peer.actorId))
    return null;
  if (type === 'create') return { ...record, name: peer.actorId, imageUrl: '', meta: {} };
  if (record.name !== peer.actorId || record.imageUrl !== '' || Object.keys(record.meta).length > 0)
    return null;
  return record;
};
