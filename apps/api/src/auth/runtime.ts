import {
  type AccessCredentialService,
  CLIENT_ADDRESS_HEADER,
  type HumanActorResolver,
  type HumanAuth,
} from '@shelf/auth';
import { AuthorizationDeniedError, type Authorizer } from '@shelf/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { type Authenticator, requestCredentialFor } from '../authenticate.js';
import type { LiveRevocations } from '../live/revocations.js';

const refreshedSessionCookies = new WeakMap<FastifyRequest, string[]>();

function requestHeaders(request: FastifyRequest): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else if (value !== undefined) {
      headers.set(name, String(value));
    }
  }
  headers.delete(CLIENT_ADDRESS_HEADER);
  // Fastify sets `ips` only when proxy trust is configured, so `ip` is then the verified client.
  if (request.ips !== undefined) {
    headers.delete('x-forwarded-for');
    headers.set(CLIENT_ADDRESS_HEADER, request.ip);
  }
  return headers;
}

function readBearer(header: string): string | undefined {
  return /^Bearer ([^\s]+)$/.exec(header)?.[1];
}

export function createHybridAuthenticator(options: {
  humanAuth: HumanAuth;
  credentials: AccessCredentialService;
  actors: HumanActorResolver;
}): Authenticator {
  return {
    async authenticate(request) {
      const authorization = request.headers.authorization;
      if (authorization !== undefined) {
        const token = readBearer(authorization);
        if (token === undefined) return undefined;
        const actor = await options.credentials.authenticate(token);
        return actor === undefined
          ? undefined
          : {
              installationId: actor.installationId,
              actorId: actor.actorId,
              credentialId: actor.credentialId,
              authenticationMethod: 'access-credential',
            };
      }
      const human = await options.humanAuth.authenticate(requestHeaders(request));
      if (human === undefined) return undefined;
      if (human.refreshedCookies !== undefined)
        refreshedSessionCookies.set(request, human.refreshedCookies);
      const actor = await options.actors.findHumanActorByAuthUserId(human.userId);
      return actor === undefined ? undefined : { ...actor, authenticationMethod: 'human-session' };
    },
    async authenticateLive(request) {
      const authorization = request.headers.authorization;
      if (authorization !== undefined) {
        const token = readBearer(authorization);
        if (token === undefined) return undefined;
        const actor = await options.credentials.authenticate(token);
        if (actor === undefined) return undefined;
        return {
          kind: 'access-credential',
          id: actor.credentialId,
          installationId: actor.installationId,
          actorId: actor.actorId,
          ...(actor.displayName ? { displayName: actor.displayName } : {}),
          async isActive() {
            const current = await options.credentials.authenticate(token);
            return (
              current?.credentialId === actor.credentialId &&
              current.actorId === actor.actorId &&
              current.installationId === actor.installationId
            );
          },
        };
      }

      const cookie = request.headers.cookie;
      if (cookie === undefined) return undefined;
      const headers = new Headers({ cookie });
      const session = await options.humanAuth.authenticateSession?.(headers);
      if (session === undefined) return undefined;
      const actor = await options.actors.findHumanActorByAuthUserId(session.userId);
      if (actor === undefined) return undefined;
      return {
        ...actor,
        kind: 'human-session',
        ...(session.name ? { displayName: session.name } : {}),
        id: session.sessionId,
        expiresAt: session.expiresAt.getTime(),
        async isActive() {
          const current = await options.humanAuth.authenticateSession?.(headers);
          if (current?.sessionId !== session.sessionId || current.userId !== session.userId)
            return false;
          const identity = await options.actors.findHumanActorByAuthUserId(current.userId);
          return (
            identity?.actorId === actor.actorId && identity.installationId === actor.installationId
          );
        },
      };
    },
  };
}

export function createShelfAuthorizer(credentials: AccessCredentialService): Authorizer {
  return {
    async authorize(request) {
      const credentialId = request.credentialId ?? requestCredentialFor(request) ?? null;
      const allowed = await credentials.authorize({ ...request, credentialId });
      if (!allowed) throw new AuthorizationDeniedError();
    },
  };
}

export async function registerHumanAuthRoutes(
  app: FastifyInstance,
  humanAuth: HumanAuth,
  revocations?: LiveRevocations,
): Promise<void> {
  app.addHook('onSend', async (request, reply) => {
    const cookies = refreshedSessionCookies.get(request);
    if (cookies !== undefined) reply.header('set-cookie', cookies);
  });
  app.route({
    method: ['GET', 'POST'],
    url: '/api/auth/*',
    schema: { hide: true },
    async handler(request, reply) {
      const url = new URL(request.url, humanAuth.baseUrl);
      const authPath = url.pathname.replace(/\/$/u, '');
      const endsSessions =
        revocations !== undefined &&
        ((request.method === 'POST' &&
          /^\/api\/auth\/(?:sign-out|revoke-sessions?|revoke-other-sessions|delete-user)$/u.test(
            authPath,
          )) ||
          (request.method === 'GET' && authPath === '/api/auth/delete-user/callback'));
      const ending =
        endsSessions && authPath === '/api/auth/sign-out'
          ? await humanAuth.authenticateSession?.(requestHeaders(request))
          : undefined;
      const response = await humanAuth.handle(
        new Request(url, {
          method: request.method,
          headers: requestHeaders(request),
          ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        }),
      );
      if (endsSessions && (response.ok || response.status === 302)) {
        revocations?.publish(
          ending === undefined
            ? { kind: 'sessions-changed' }
            : { kind: 'session', id: ending.sessionId },
        );
      }
      reply.status(response.status);
      for (const [name, value] of response.headers) {
        if (name !== 'set-cookie') reply.header(name, value);
      }
      const cookies = response.headers.getSetCookie();
      if (cookies.length > 0) reply.header('set-cookie', cookies);
      const body = await response.text();
      return reply.send(body.length === 0 ? null : body);
    },
  });
}
