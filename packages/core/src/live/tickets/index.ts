import type {
  LiveTicketEngine,
  LiveTicketProof,
  LiveTicketRequest,
  LiveTicketResponse,
} from '@shelf/contracts';

export type LiveMemberAuthority = Readonly<{
  kind: 'human-session' | 'access-credential';
  id: string;
  installationId: string;
  actorId: string;
  expiresAt?: number;
  isActive(): Promise<boolean>;
}>;

export type LiveAuthority =
  | LiveMemberAuthority
  | Readonly<{ kind: 'protected-session'; shareId: string; sessionId: string; expiresAt: number }>
  | Readonly<{ kind: 'public'; shareId: string; selector: string }>;

export interface LiveAccess {
  epoch: number;
  expiresAt?: number;
}

export interface LiveAccessPolicy {
  authorize(
    request: Readonly<LiveTicketRequest>,
    authority: LiveAuthority,
    signal?: AbortSignal,
  ): Promise<LiveAccess | undefined>;
}

// The persistence adapter reads the current epoch, edit mode, and engine of an active live artifact.
export interface LiveArtifactAccess {
  installationId: string;
  workspaceId: string;
  engine: LiveTicketEngine;
  epoch: number;
  editMode: 'open' | 'locked';
}

export interface LiveArtifactAccessReader {
  findActiveLiveArtifact(
    artifactId: string,
    signal?: AbortSignal,
  ): Promise<LiveArtifactAccess | undefined>;
  mayEdit(
    artifact: LiveArtifactAccess,
    authority: LiveMemberAuthority,
    signal?: AbortSignal,
  ): Promise<boolean>;
}

export type LiveAgentClaim = Readonly<{ actorId: string; name: string }>;

export type LiveTicketClaims = Readonly<
  LiveTicketRequest & LiveAccess & { authority: LiveAuthority; agent?: LiveAgentClaim }
>;

export interface LiveTicketService {
  mint(claims: LiveTicketClaims): LiveTicketResponse | undefined;
  consume(proof: LiveTicketProof): LiveTicketClaims | undefined;
  prune(): void;
}

const TICKET_TTL_MS = 60_000;
const MAX_TICKETS = 10_000;

export function createLiveTicketService(options: {
  now(): number;
  random(): string;
}): LiveTicketService {
  const tickets = new Map<string, { claims: LiveTicketClaims; expiresAt: number }>();
  function prune(): void {
    const now = options.now();
    for (const [ticket, entry] of tickets) {
      if (entry.expiresAt <= now) tickets.delete(ticket);
      else break;
    }
  }
  return {
    mint(claims) {
      prune();
      if (tickets.size >= MAX_TICKETS) return undefined;
      const ticket = options.random();
      if (!/^[A-Za-z0-9_-]{43}$/u.test(ticket) || tickets.has(ticket)) return undefined;
      const expiresAt = options.now() + TICKET_TTL_MS;
      tickets.set(ticket, {
        claims: Object.freeze({
          ...claims,
          authority: Object.freeze({ ...claims.authority }),
          ...(claims.agent === undefined ? {} : { agent: Object.freeze({ ...claims.agent }) }),
        }),
        expiresAt,
      });
      return { ticket, expiresAt: new Date(expiresAt).toISOString() };
    },
    consume({ ticket, artifactId, engine }) {
      const entry = tickets.get(ticket);
      if (entry === undefined) return undefined;
      tickets.delete(ticket);
      if (
        entry.expiresAt <= options.now() ||
        entry.claims.artifactId !== artifactId ||
        entry.claims.engine !== engine
      )
        return undefined;
      return entry.claims;
    },
    prune,
  };
}
