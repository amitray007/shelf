import type { ProtectedSessionAuthority } from '@shelf/contracts';

import { slideIdFromHash } from './live/slide-fragment.js';

const SHARE_ID_PATTERN = /^shr_[A-Za-z0-9_-]{22}$/;
const PUBLIC_CODE_PATTERN = /^[A-Za-z0-9_-]{12}$/;
const CAPABILITY_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class IncompleteShareLinkError extends Error {
  constructor() {
    super('This protected link is incomplete.');
    this.name = 'IncompleteShareLinkError';
  }
}

export type ViewerShareReference =
  | { readonly accessType: 'protected'; readonly shareId: string }
  | { readonly accessType: 'public'; readonly publicCode: string };

interface CapabilityLocation {
  readonly hash: string;
  readonly pathname: string;
  readonly search: string;
}

interface CapabilityHistory {
  readonly state: unknown;
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

interface CaptureShareCapabilityInput {
  readonly shareId: string;
  readonly location: CapabilityLocation;
  readonly history: CapabilityHistory;
  readonly sessionStorage: Storage;
}

export function isShareId(value: string): boolean {
  return SHARE_ID_PATTERN.test(value);
}

export function isShareCapability(value: string): boolean {
  return CAPABILITY_PATTERN.test(value);
}

export function isPublicCode(value: string): boolean {
  return PUBLIC_CODE_PATTERN.test(value);
}

export function isProtectedSessionId(value: string): boolean {
  return SESSION_ID_PATTERN.test(value);
}

export function shareReferenceFromViewerPath(pathname: string): ViewerShareReference | null {
  const match = /^\/s\/([^/]+)\/?$/.exec(pathname);
  const value = match?.[1] ?? '';
  if (isShareId(value)) return { accessType: 'protected', shareId: value };
  if (isPublicCode(value)) return { accessType: 'public', publicCode: value };
  return null;
}

export function capabilityStorageKey(shareId: string): string {
  return `shelf:share-capability:${shareId}`;
}

export function protectedSessionIdStorageKey(shareId: string): string {
  return `shelf:protected-session-id:${shareId}`;
}

export function protectedViewerTokenStorageKey(shareId: string): string {
  return `shelf:protected-viewer-token:${shareId}`;
}

// The session ID and viewer token persist per browser, so a reopened tab keeps its access. The
// link secret itself stays tab-scoped and is discarded once the server issues a token.
export function protectedSessionStorage(): Storage {
  return window.localStorage;
}

export function readOrCreateProtectedSessionId(
  shareId: string,
  storage: Storage,
  randomUUID: () => string = () => crypto.randomUUID(),
): string | null {
  if (!isShareId(shareId)) return null;
  try {
    const existing = storage.getItem(protectedSessionIdStorageKey(shareId));
    if (existing !== null && isProtectedSessionId(existing)) return existing;
    const created = randomUUID();
    if (!isProtectedSessionId(created)) return null;
    storage.setItem(protectedSessionIdStorageKey(shareId), created);
    return created;
  } catch {
    return null;
  }
}

export function readProtectedViewerToken(shareId: string, storage: Storage): string | null {
  try {
    const token = storage.getItem(protectedViewerTokenStorageKey(shareId));
    return token !== null && token.length >= 24 && token.length <= 4096 ? token : null;
  } catch {
    return null;
  }
}

export function saveProtectedSessionAuthority(
  storage: Storage,
  authority: ProtectedSessionAuthority,
): void {
  try {
    storage.setItem(protectedSessionIdStorageKey(authority.shareId), authority.sessionId);
    storage.setItem(protectedViewerTokenStorageKey(authority.shareId), authority.token);
  } catch {
    // A viewer can still use the returned authority for this navigation.
  }
}

export function forgetProtectedSessionAuthority(shareId: string, storage: Storage): void {
  try {
    storage.removeItem(protectedSessionIdStorageKey(shareId));
    storage.removeItem(protectedViewerTokenStorageKey(shareId));
  } catch {
    // A rejected token still fails this navigation without writable storage.
  }
}

export function forgetShareCapability(shareId: string, sessionStorage: Storage): void {
  try {
    sessionStorage.removeItem(capabilityStorageKey(shareId));
  } catch {
    // The capability is tab-scoped and expires with the tab.
  }
}

export function captureShareCapability(input: CaptureShareCapabilityInput): string | null {
  if (!isShareId(input.shareId)) return null;

  const fragment = input.location.hash.startsWith('#')
    ? input.location.hash.slice(1)
    : input.location.hash;

  const [candidate = '', suffix, ...extra] = fragment.split('&');
  const slide = suffix === undefined ? undefined : slideIdFromHash(`#${suffix}`);
  if (input.location.hash.length > 0 && slideIdFromHash(input.location.hash) === undefined) {
    input.history.replaceState(
      input.history.state,
      '',
      `${input.location.pathname}${input.location.search}${
        isShareCapability(candidate) && slide !== undefined && extra.length === 0
          ? `#slide=${slide}`
          : ''
      }`,
    );

    if (
      !isShareCapability(candidate) ||
      (suffix !== undefined && slide === undefined) ||
      extra.length > 0
    ) {
      // A malformed link never persists, but it does not erase this browser's existing access.
      forgetShareCapability(input.shareId, input.sessionStorage);
      return null;
    }

    try {
      input.sessionStorage.setItem(capabilityStorageKey(input.shareId), candidate);
    } catch {
      // The current navigation can continue even when storage is unavailable.
    }
    return candidate;
  }

  try {
    const stored = input.sessionStorage.getItem(capabilityStorageKey(input.shareId));
    return stored !== null && isShareCapability(stored) ? stored : null;
  } catch {
    return null;
  }
}
