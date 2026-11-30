import { Readable } from 'node:stream';

import {
  AuthorizationDeniedError,
  ShelfCoreError,
  type LiveAuthority,
  type LiveRepositories,
} from '@shelf/core';
import { liveAssetUrl } from '@shelf/core/live/doc';
import type { FastifyInstance, FastifyRequest } from 'fastify';

import type { ShelfAppDependencies } from '../../../app.js';
import { AuthenticationRequiredError } from '../../../plugins/errors.js';
import { readViewerSessionCookie } from '../../../routes/shares.js';
import { DEFAULT_BOARD_ASSET_MAX_BYTES } from '../../../server-config.js';
import { richTextReferencesAsset } from '../../content/images.js';
import { imageAssetName, storeLiveAssetBytes } from '../../asset-bytes.js';
import { createLiveAccessPolicy } from '../../access.js';
import type { LiveRoutesOptions } from '../../routes.js';
import { liveVisitorReadLimiter } from '../../visitor-limits.js';
import { boardReferencesAsset, decodeBoardSnapshot } from './snapshot.js';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const route = '/api/v1/live/:artifactId/assets';
const publicRoute = '/api/v1/public/shares';

function unavailable() {
  return new ShelfCoreError('ARTIFACT_NOT_FOUND', 'The live asset was not found.', {
    retryable: false,
  });
}

function imageType(bytes: Buffer): string {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (/^GIF8[79]a$/u.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  throw new ShelfCoreError('INVALID_REQUEST', 'Upload a PNG, JPEG, GIF, or WebP image.', {
    retryable: false,
  });
}

export function registerLiveAssets(
  app: FastifyInstance,
  dependencies: ShelfAppDependencies,
  { artifacts, origin, boardAssetMaxBytes = DEFAULT_BOARD_ASSET_MAX_BYTES }: LiveRoutesOptions,
  repositories: LiveRepositories,
  boardEnabled: boolean,
): void {
  const policy = createLiveAccessPolicy(dependencies, artifacts);
  const now = dependencies.shareClock ?? (() => new Date());
  const limitVisitor = liveVisitorReadLimiter(app, now);

  async function member(request: FastifyRequest): Promise<LiveAuthority> {
    const authority = await dependencies.authenticator.authenticateLive?.(request);
    if (authority === undefined) throw new AuthenticationRequiredError();
    return authority;
  }

  async function asset(artifactId: string, name: string, authority: LiveAuthority) {
    if (!/^[a-f0-9]{64}$/u.test(name)) throw unavailable();
    const settings = await repositories.getSettings(artifactId);
    const kind = settings?.liveType;
    if (kind !== 'doc' && kind !== 'slides' && !(kind === 'board' && boardEnabled))
      throw unavailable();
    const access = await policy.authorize(
      { artifactId, engine: kind === 'board' ? 'tldraw' : 'yjs', permission: 'view' },
      authority,
    );
    if (access?.epoch !== settings?.epoch || access === undefined) throw unavailable();
    const path = `assets/${name}`;
    if ('shareId' in authority) {
      if (kind === 'board') {
        const committed = await repositories.readState(artifactId);
        if (
          committed?.state.epoch !== access.epoch ||
          !boardReferencesAsset(decodeBoardSnapshot(committed.state.state), artifactId, path)
        )
          throw unavailable();
      } else if (
        !(await richTextReferencesAsset(
          repositories,
          { artifactId, epoch: access.epoch },
          kind,
          path,
        ))
      ) {
        throw unavailable();
      }
    }
    const file = await repositories.readLiveAsset(artifactId, path);
    if (file === undefined) throw unavailable();
    return file;
  }

  if (boardEnabled)
    app.post<{ Params: { artifactId: string } }>(
      route,
      { schema: { hide: true } },
      async (request, reply) => {
        const { artifactId } = request.params;
        const authority = await member(request);
        if (
          authority.kind === 'human-session' &&
          request.headers.origin !== undefined &&
          request.headers.origin !== origin
        ) {
          throw new AuthorizationDeniedError();
        }
        const access = await policy.authorize(
          { artifactId, engine: 'tldraw', permission: 'edit' },
          authority,
        );
        if (access === undefined) throw new AuthorizationDeniedError();
        const file = await request.file({
          limits: { fileSize: MAX_IMAGE_BYTES, files: 1, parts: 1 },
        });
        if (file === undefined)
          throw new ShelfCoreError('INVALID_REQUEST', 'An image file is required.', {
            retryable: false,
          });
        const store = dependencies.contentStore;
        const bytes = await file.toBuffer();
        const mediaType = imageType(bytes);
        const name = imageAssetName(bytes);
        const content = await storeLiveAssetBytes(store, bytes, name);
        const discardUpload = async () => {
          if (!('deleteSealed' in store) || typeof store.deleteSealed !== 'function')
            throw new Error('Board asset storage must support sealed-object cleanup.');
          await store.deleteSealed(content.contentId);
        };
        const path = `assets/${name}`;

        let registered: Awaited<ReturnType<typeof repositories.registerLiveAsset>>;
        let mayHaveCommitted = false;
        try {
          const current = await policy.authorize(
            { artifactId, engine: 'tldraw', permission: 'edit' },
            authority,
          );
          if (current?.epoch !== access.epoch) throw new AuthorizationDeniedError();
          registered = await repositories.transaction(artifactId, async (transaction) => {
            const registeredContent = await transaction.registerLiveAsset({
              artifactId,
              epoch: access.epoch,
              mediaType,
              path,
              content,
              maxTotalBytes: boardAssetMaxBytes,
            });
            mayHaveCommitted = registeredContent.contentId === content.contentId;
            return registeredContent;
          });
        } catch (error) {
          // The artifact lock waits for an in-flight commit before checking its outcome.
          const canDiscard =
            !mayHaveCommitted ||
            (await repositories
              .transaction(artifactId, (transaction) => transaction.readLiveAsset(artifactId, path))
              .then((current) => current?.content.contentId !== content.contentId)
              .catch(() => false));
          if (canDiscard)
            await discardUpload().catch((err: unknown) => {
              request.log.error({ err }, 'Could not discard failed board asset upload.');
            });
          throw error;
        }
        if (registered.contentId !== content.contentId) await discardUpload();
        return reply
          .code(201)
          .header('Cache-Control', 'no-store')
          .send({ src: liveAssetUrl(artifactId, name) });
      },
    );

  const send = async (file: Awaited<ReturnType<typeof asset>>) =>
    Readable.from(await dependencies.contentReader.read(file.content, {}));

  app.get<{ Params: { artifactId: string; name: string } }>(
    `${route}/:name`,
    { schema: { hide: true } },
    async (request, reply) => {
      const { artifactId, name } = request.params;
      const file = await asset(artifactId, name, await member(request));
      return reply
        .type(file.mediaType)
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .send(await send(file));
    },
  );

  app.get<{ Params: { shareId: string; name: string } }>(
    `${publicRoute}/:shareId/live/assets/:name`,
    { schema: { hide: true } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      if (!limitVisitor(request, reply)) return reply;
      const { shareId, name } = request.params;
      const token = readViewerSessionCookie(request, shareId);
      const session =
        token === undefined
          ? undefined
          : dependencies.viewerSessionTokenCodec.verify(token, { shareId, now: now() });
      const share =
        session === undefined ? undefined : await dependencies.shareRepository.findShare(shareId);
      if (session === undefined || share === undefined) throw unavailable();
      const file = await asset(share.artifactId, name, {
        kind: 'protected-session',
        shareId,
        sessionId: session.sessionId,
        expiresAt: Date.parse(session.accessExpiresAt),
      });
      return reply
        .type(file.mediaType)
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .send(await send(file));
    },
  );

  app.get<{ Params: { selector: string; name: string } }>(
    `${publicRoute}/by-selector/:selector/live/assets/:name`,
    { schema: { hide: true } },
    async (request, reply) => {
      void reply.header('Cache-Control', 'no-store');
      if (!limitVisitor(request, reply)) return reply;
      const { selector, name } = request.params;
      const share = await dependencies.shareRepository.findShareByPublicCode(selector);
      if (share === undefined) throw unavailable();
      const file = await asset(share.artifactId, name, {
        kind: 'public',
        shareId: share.shareId,
        selector,
      });
      return reply
        .type(file.mediaType)
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .send(await send(file));
    },
  );
}
