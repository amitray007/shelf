import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import {
  defaultLiveGroupingOptions,
  type LiveGroupingOptions,
  validatedTrustedResourceOrigins,
} from '@shelf/core';
import ipaddr from 'ipaddr.js';
import { validatedAppOrigin } from '@shelf/renderer';
import {
  installationIdFromEnvironment,
  requiredEnvironmentValue,
  type ShelfEnvironment,
} from './environment.js';
import type { ShelfPersistenceConfig } from './persistence.js';
import { shelfPersistenceConfigFromEnv } from './persistence-env.js';

export type ShelfServerEnvironment = ShelfEnvironment;

export const DEFAULT_MAX_FILE_BYTES = 256 * 1024 * 1024;
export const MAX_CONFIGURED_FILE_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_BOARD_ASSET_MAX_BYTES = 100 * 1024 * 1024;

export interface ShelfServerConfig {
  host: string;
  port: number;
  maxFileBytes: number;
  trustProxy?: number | string[];
  boardEnabled?: boolean;
  tldrawLicenseKey?: string;
  boardAssetMaxBytes?: number;
  sheetsEnabled?: boolean;
  liveGrouping?: LiveGroupingOptions;
  liveAgentPacing?: LiveAgentPacing;
  installationId: string;
  auth: { baseUrl: string; secret: string };
  share: { signingKey: string };
  /** Privacy hashing is deliberately independent from share capability signing. */
  privacy?: { key: string };
  commentAbuseCleanup?: {
    intervalMs?: number;
    batchSize?: number;
    now?: () => Date;
    setInterval?: typeof setInterval;
    clearInterval?: typeof clearInterval;
  };
  artifactRetentionCleanup?: {
    intervalMs?: number;
    batchSize?: number;
    now?: () => Date;
    setInterval?: typeof setInterval;
    clearInterval?: typeof clearInterval;
  };
  rendererPublicOrigin?: string;
  trustedResourceOrigins?: readonly string[];
  allowedFrameOrigins?: string[];
  webRoot?: string;
  persistence: ShelfPersistenceConfig;
}

/**
 * Origins allowed to frame Shelf, given as a space or comma separated list.
 *
 * Framing is refused by default, so an operator embedding Shelf in a dashboard
 * has to name every origin. Each one reuses the renderer origin rules, which
 * reject credentials, paths, and plaintext outside loopback.
 */
function parseAllowedFrameOrigins(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const entries = value
    .split(/[\s,]+/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return undefined;
  return entries.map((entry) => {
    try {
      return validatedAppOrigin(entry);
    } catch {
      throw new Error(
        'SHELF_ALLOWED_FRAME_ORIGINS must list HTTPS origins, or HTTP loopback origins, without a path.',
      );
    }
  });
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]' ||
    hostname === '127.0.0.1' ||
    (isIP(hostname) === 4 && hostname.startsWith('127.'))
  );
}

function parseTrustProxy(value: string | undefined): number | string[] | undefined {
  const text = value?.trim();
  if (text === undefined || text === '' || text === 'false' || text === '0') return undefined;
  if (/^\d+$/u.test(text) && Number.isSafeInteger(Number(text))) return Number(text);
  const ranges = text.split(/[\s,]+/u);
  if (ranges.some((range) => !ipaddr.isValidCIDR(range))) {
    throw new Error('SHELF_TRUST_PROXY must be a hop count or a list of proxy CIDRs.');
  }
  return ranges;
}

function parseMaxFileBytes(value: string | undefined): number {
  if (value === undefined) return DEFAULT_MAX_FILE_BYTES;
  if (!/^\d+$/u.test(value)) {
    throw new Error(
      `SHELF_MAX_FILE_BYTES must be a positive safe integer no greater than ${MAX_CONFIGURED_FILE_BYTES}.`,
    );
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_CONFIGURED_FILE_BYTES) {
    throw new Error(
      `SHELF_MAX_FILE_BYTES must be a positive safe integer no greater than ${MAX_CONFIGURED_FILE_BYTES}.`,
    );
  }
  return parsed;
}

export async function loadSecret(
  environment: ShelfServerEnvironment,
  options: { inlineName: string; fileName: string; label: string },
): Promise<string> {
  const inline = environment[options.inlineName];
  const file = environment[options.fileName];
  if ((inline === undefined) === (file === undefined)) {
    throw new Error(`Configure exactly one of ${options.inlineName} or ${options.fileName}.`);
  }
  const secret = inline ?? (await readFile(file as string, 'utf8')).replace(/\r?\n$/u, '');
  if (
    secret.length < 32 ||
    secret.includes('\u0000') ||
    secret.includes('\r') ||
    secret.includes('\n')
  ) {
    throw new Error(`The configured ${options.label} is invalid.`);
  }
  return secret;
}

export function loadShareSigningKey(environment: ShelfServerEnvironment): Promise<string> {
  return loadSecret(environment, {
    inlineName: 'SHELF_SHARE_SIGNING_KEY',
    fileName: 'SHELF_SHARE_SIGNING_KEY_FILE',
    label: 'share signing key',
  });
}

export function loadPrivacyKey(environment: ShelfServerEnvironment): Promise<string> {
  return loadSecret(environment, {
    inlineName: 'SHELF_PRIVACY_KEY',
    fileName: 'SHELF_PRIVACY_KEY_FILE',
    label: 'privacy key',
  });
}

export type LiveAgentPacing = 'auto' | 'always' | 'off';

function boardAssetMaxBytes(value: string | undefined): number {
  if (value === undefined) return DEFAULT_BOARD_ASSET_MAX_BYTES;
  const bytes = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(bytes) || bytes <= 0)
    throw new Error('SHELF_LIVE_BOARD_ASSET_MAX_BYTES must be a positive safe integer.');
  return bytes;
}

function liveDuration(
  environment: ShelfServerEnvironment,
  name: string,
  unitMs: number,
  fallback: number,
): number {
  const value = environment[name];
  if (value === undefined) return fallback;
  const ms = Number(value) * unitMs;
  if (!/^\d+$/u.test(value) || ms <= 0 || ms > 2_147_483_647)
    throw new Error(`${name} must be a positive integer within the timer limit.`);
  return ms;
}

export async function loadShelfServerConfig(
  environment: ShelfServerEnvironment = process.env,
): Promise<ShelfServerConfig> {
  const installationId = installationIdFromEnvironment(environment);

  const baseUrl = new URL(requiredEnvironmentValue(environment, 'SHELF_AUTH_BASE_URL'));
  if (!['http:', 'https:'].includes(baseUrl.protocol)) {
    throw new Error('SHELF_AUTH_BASE_URL must use HTTP or HTTPS.');
  }
  if (baseUrl.protocol !== 'https:' && !isLoopback(baseUrl.hostname)) {
    throw new Error('SHELF_AUTH_BASE_URL must use HTTPS except on loopback.');
  }
  if (
    baseUrl.username.length > 0 ||
    baseUrl.password.length > 0 ||
    baseUrl.pathname !== '/' ||
    baseUrl.search.length > 0 ||
    baseUrl.hash.length > 0
  ) {
    throw new Error('SHELF_AUTH_BASE_URL must be an origin without credentials, path, or query.');
  }

  const portText = environment.SHELF_PORT ?? '3000';
  const port = Number(portText);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('SHELF_PORT must be an integer from 1 to 65535.');
  }

  const maxFileBytes = parseMaxFileBytes(environment.SHELF_MAX_FILE_BYTES);

  const host = environment.SHELF_HOST ?? '127.0.0.1';
  if (
    host.length === 0 ||
    host.length > 253 ||
    host.includes('\u0000') ||
    host.includes('\r') ||
    host.includes('\n')
  ) {
    throw new Error('SHELF_HOST is invalid.');
  }

  const webRoot = environment.SHELF_WEB_ROOT;
  if (
    webRoot !== undefined &&
    (webRoot.length === 0 ||
      webRoot.includes('\u0000') ||
      webRoot.includes('\r') ||
      webRoot.includes('\n'))
  ) {
    throw new Error('SHELF_WEB_ROOT is invalid.');
  }
  const rendererPublicOrigin =
    environment.SHELF_RENDERER_PUBLIC_ORIGIN === undefined
      ? undefined
      : validatedAppOrigin(environment.SHELF_RENDERER_PUBLIC_ORIGIN);
  if (
    rendererPublicOrigin !== undefined &&
    new URL(rendererPublicOrigin).hostname === baseUrl.hostname
  ) {
    throw new Error('SHELF_RENDERER_PUBLIC_ORIGIN must use a different hostname from Shelf.');
  }
  const allowedFrameOrigins = parseAllowedFrameOrigins(environment.SHELF_ALLOWED_FRAME_ORIGINS);

  const trustProxy = parseTrustProxy(environment.SHELF_TRUST_PROXY);
  const tldrawLicenseKey = environment.SHELF_TLDRAW_LICENSE_KEY?.trim();
  const liveAgentPacing = environment.SHELF_LIVE_AGENT_PACING ?? 'auto';
  if (liveAgentPacing !== 'auto' && liveAgentPacing !== 'always' && liveAgentPacing !== 'off')
    throw new Error('SHELF_LIVE_AGENT_PACING must be auto, always, or off.');
  const defaults = defaultLiveGroupingOptions;
  return {
    ...(trustProxy === undefined ? {} : { trustProxy }),
    boardEnabled: Boolean(tldrawLicenseKey),
    ...(tldrawLicenseKey ? { tldrawLicenseKey } : {}),
    liveGrouping: {
      idleMs: liveDuration(environment, 'SHELF_LIVE_IDLE_SECONDS', 1_000, defaults.idleMs),
      maxWindowMs: liveDuration(
        environment,
        'SHELF_LIVE_MAX_GROUP_MINUTES',
        60_000,
        defaults.maxWindowMs,
      ),
      handoffMs: liveDuration(environment, 'SHELF_LIVE_HANDOFF_SECONDS', 1_000, defaults.handoffMs),
    },
    liveAgentPacing,
    sheetsEnabled: environment.SHELF_LIVE_SHEETS === 'true',
    boardAssetMaxBytes: boardAssetMaxBytes(environment.SHELF_LIVE_BOARD_ASSET_MAX_BYTES),
    host,
    port,
    maxFileBytes,
    installationId,
    trustedResourceOrigins: validatedTrustedResourceOrigins(
      (environment.SHELF_RENDERER_TRUSTED_RESOURCE_ORIGINS ?? '').split(/[\s,]+/u).filter(Boolean),
      baseUrl.origin,
    ),
    auth: {
      baseUrl: baseUrl.toString().replace(/\/$/u, ''),
      secret: await loadSecret(environment, {
        inlineName: 'SHELF_AUTH_SECRET',
        fileName: 'SHELF_AUTH_SECRET_FILE',
        label: 'authentication secret',
      }),
    },
    share: {
      signingKey: await loadShareSigningKey(environment),
    },
    privacy: {
      key: await loadPrivacyKey(environment),
    },
    ...(rendererPublicOrigin === undefined ? {} : { rendererPublicOrigin }),
    ...(allowedFrameOrigins === undefined ? {} : { allowedFrameOrigins }),
    ...(webRoot === undefined ? {} : { webRoot }),
    persistence: shelfPersistenceConfigFromEnv(environment),
  };
}
