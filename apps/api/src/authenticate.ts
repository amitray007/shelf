import { AsyncLocalStorage } from 'node:async_hooks';

import { AuthorizationDeniedError, type LiveMemberAuthority } from '@shelf/core';
import type { FastifyRequest } from 'fastify';

import { AuthenticationRequiredError } from './plugins/errors.js';

export interface AuthenticationContext {
  installationId: string;
  actorId: string;
  credentialId?: string;
  authenticationMethod?: 'human-session' | 'access-credential';
}

// Core operations carry an actor for provenance. Bind bearer authorization to the request token.
const requestAuthentication = new AsyncLocalStorage<{ identity?: AuthenticationContext }>();

export function withRequestAuthentication(done: () => void): void {
  requestAuthentication.run({}, done);
}

export function requestCredentialFor(principal: { installationId: string; actorId: string }) {
  const identity = requestAuthentication.getStore()?.identity;
  if (
    identity?.installationId === principal.installationId &&
    identity.actorId === principal.actorId
  ) {
    return identity.credentialId;
  }
  return undefined;
}

export interface Authenticator {
  authenticateLive?(request: FastifyRequest): Promise<LiveMemberAuthority | undefined>;
  authenticate(request: FastifyRequest): Promise<AuthenticationContext | undefined>;
}

export async function authenticate(
  request: FastifyRequest,
  authenticator: Authenticator,
): Promise<AuthenticationContext> {
  const context = await authenticator.authenticate(request);
  if (context === undefined) throw new AuthenticationRequiredError();
  const scope = requestAuthentication.getStore();
  if (scope !== undefined) scope.identity = context;
  return context;
}

export async function authenticateHumanSession(
  request: FastifyRequest,
  authenticator: Authenticator,
): Promise<AuthenticationContext & { authenticationMethod: 'human-session' }> {
  const context = await authenticate(request, authenticator);
  if (context.authenticationMethod !== 'human-session') throw new AuthorizationDeniedError();
  return context as AuthenticationContext & { authenticationMethod: 'human-session' };
}
