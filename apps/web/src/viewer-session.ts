import type { ProtectedSessionAuthority } from '@shelf/contracts';

const RENEW_EARLY_MS = 60 * 60 * 1000;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 5 * 60 * 1000;

type SessionKey = Pick<ProtectedSessionAuthority, 'shareId' | 'sessionId'>;
/** Exchanges a token for a new one and tracks it. */
export type RenewViewerSession = (token: string) => Promise<void>;

interface ViewerSession {
  readonly token: string;
  readonly renew: RenewViewerSession;
  /** When the token stops working, by local elapsed time. */
  readonly endsAt: number;
  dueAt: number;
  retryDelay: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
  pending?: Promise<void> | undefined;
}

const sessions = new Map<string, ViewerSession>();
let refused: () => void = () => {};
let watching = false;

const sessionKey = ({ shareId, sessionId }: SessionKey) => `${shareId}:${sessionId}`;

export function onViewerSessionRefused(handler: () => void): void {
  refused = handler;
}

// Local elapsed time decides, so a wrong device clock cannot move the renewal. A lifetime of
// an hour or less means the share itself is ending, and a new token could not last longer.
function sessionTimes(authority: ProtectedSessionAuthority) {
  const lifetime = Date.parse(authority.expiresAt) - Date.parse(authority.issuedAt);
  const endsAt = Date.now() + lifetime;
  return {
    endsAt,
    dueAt: lifetime > RENEW_EARLY_MS ? endsAt - RENEW_EARLY_MS : Number.POSITIVE_INFINITY,
  };
}

export function trackViewerSession(
  authority: ProtectedSessionAuthority,
  renew: RenewViewerSession,
): void {
  const key = sessionKey(authority);
  clearTimeout(sessions.get(key)?.timer);
  const session: ViewerSession = {
    token: authority.token,
    renew,
    ...sessionTimes(authority),
    retryDelay: FIRST_RETRY_MS,
  };
  sessions.set(key, session);
  schedule(session);
  watchPage();
}

function schedule(session: ViewerSession): void {
  clearTimeout(session.timer);
  if (session.dueAt === Number.POSITIVE_INFINITY) return;
  session.timer = setTimeout(
    () => void renewIfDue(session),
    Math.max(0, session.dueAt - Date.now()),
  );
}

function renewIfDue(session: ViewerSession): Promise<void> {
  if (Date.now() < session.dueAt) return session.pending ?? Promise.resolve();
  session.pending ??= renewSession(session);
  return session.pending;
}

async function renewSession(session: ViewerSession): Promise<void> {
  try {
    await session.renew(session.token);
  } catch (error) {
    const terminal =
      typeof error === 'object' && error !== null && 'failure' in error
        ? error.failure === 'terminal'
        : false;
    if (terminal) {
      session.dueAt = Number.POSITIVE_INFINITY;
      clearTimeout(session.timer);
      refused();
    } else {
      session.dueAt = Date.now() + session.retryDelay;
      session.retryDelay = Math.min(session.retryDelay * 2, MAX_RETRY_MS);
      schedule(session);
    }
  } finally {
    session.pending = undefined;
  }
}

/**
 * Renews every due session. Returns a promise only when a token has already ended, so that other
 * requests leave at once. A timer can be late after the device sleeps.
 */
export function dueViewerRenewal(): Promise<unknown> | undefined {
  const ended: Promise<void>[] = [];
  for (const session of sessions.values()) {
    if (Date.now() < session.dueAt) continue;
    const renewal = renewIfDue(session);
    if (Date.now() >= session.endsAt) ended.push(renewal);
  }
  return ended.length === 0 ? undefined : Promise.all(ended);
}

/** The newest token for this session, or the caller's own when none was tracked. */
export function viewerSessionToken(authority: SessionKey & { readonly token: string }): string {
  return sessions.get(sessionKey(authority))?.token ?? authority.token;
}

function watchPage(): void {
  if (watching || typeof document === 'undefined') return;
  watching = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void dueViewerRenewal();
  });
  window.addEventListener('online', () => void dueViewerRenewal());
}
