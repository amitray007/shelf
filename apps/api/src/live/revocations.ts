import type { LiveTicketClaims } from '@shelf/core';
import type { FastifyInstance } from 'fastify';

export type LiveRevocation =
  | { kind: 'share' | 'credential' | 'session' | 'trash' | 'locked'; id: string }
  | { kind: 'sessions-changed' | 'artifacts-changed' };

export interface LiveRevocations {
  publish(event: LiveRevocation): void;
  subscribe(listener: (event: LiveRevocation) => void): () => void;
}

export function createLiveRevocations(): LiveRevocations {
  const listeners = new Set<(event: LiveRevocation) => void>();
  return {
    publish(event) {
      for (const listener of listeners) listener(event);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const buses = new WeakMap<FastifyInstance, LiveRevocations>();

export function liveRevocationsFor(app: FastifyInstance): LiveRevocations {
  const existing = buses.get(app);
  if (existing !== undefined) return existing;
  const bus = createLiveRevocations();
  buses.set(app, bus);
  return bus;
}

export function matchesRevocation(claims: LiveTicketClaims, event: LiveRevocation): boolean {
  const { authority } = claims;
  switch (event.kind) {
    case 'share':
      return 'shareId' in authority && authority.shareId === event.id;
    case 'credential':
      return authority.kind === 'access-credential' && authority.id === event.id;
    case 'session':
      return authority.kind === 'human-session' && authority.id === event.id;
    case 'sessions-changed':
      return authority.kind === 'human-session';
    case 'artifacts-changed':
      return true;
    case 'trash':
      return claims.artifactId === event.id;
    case 'locked':
      return (
        claims.artifactId === event.id &&
        claims.permission === 'edit' &&
        authority.kind === 'human-session'
      );
    // no default
  }
}
