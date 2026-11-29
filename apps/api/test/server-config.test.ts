import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_FILE_BYTES,
  loadShelfServerConfig,
  MAX_CONFIGURED_FILE_BYTES,
} from '../src/server-config.js';

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true })));
});

function environment(overrides: Record<string, string | undefined> = {}) {
  return {
    DATABASE_URL: 'postgresql://shelf@postgres/shelf',
    SHELF_STORAGE_DRIVER: 'local',
    SHELF_STORAGE_LOCAL_ROOT: '/var/lib/shelf/content',
    SHELF_INSTALLATION_ID: 'installation-main',
    SHELF_AUTH_BASE_URL: 'https://shelf.example.test',
    SHELF_AUTH_SECRET: 'a'.repeat(32),
    SHELF_SHARE_SIGNING_KEY: 's'.repeat(32),
    SHELF_PRIVACY_KEY: 'p'.repeat(32),
    ...overrides,
  };
}

describe('loadShelfServerConfig', () => {
  it('uses the same exact-origin fallback as the renderer and rejects the dashboard host', async () => {
    expect(
      (
        await loadShelfServerConfig(
          environment({
            SHELF_RENDERER_TRUSTED_RESOURCE_ORIGINS:
              'https://CDN.example:443/, https://fonts.example',
          }),
        )
      ).trustedResourceOrigins,
    ).toEqual(['https://cdn.example', 'https://fonts.example']);
    await expect(
      loadShelfServerConfig(
        environment({ SHELF_RENDERER_TRUSTED_RESOURCE_ORIGINS: 'https://shelf.example.test:8443' }),
      ),
    ).rejects.toThrow('application hostname');
  });
  it('loads explicit production settings with conservative bind defaults', async () => {
    await expect(loadShelfServerConfig(environment())).resolves.toMatchObject({
      host: '127.0.0.1',
      port: 3000,
      maxFileBytes: DEFAULT_MAX_FILE_BYTES,
      installationId: 'installation-main',
      auth: { baseUrl: 'https://shelf.example.test', secret: 'a'.repeat(32) },
      share: { signingKey: 's'.repeat(32) },
      privacy: { key: 'p'.repeat(32) },
      persistence: {
        postgres: { connectionString: 'postgresql://shelf@postgres/shelf' },
        content: { driver: 'local', root: '/var/lib/shelf/content' },
      },
    });
  });

  it('defaults to direct IPs and disables boards and sheets', async () => {
    const config = await loadShelfServerConfig(environment());
    expect(config.trustProxy).toBeUndefined();
    expect(config).toMatchObject({
      boardEnabled: false,
      sheetsEnabled: false,
      boardAssetMaxBytes: 104_857_600,
    });
  });

  it('accepts explicit proxy ranges and opt-in live types', async () => {
    await expect(
      loadShelfServerConfig(
        environment({
          SHELF_TRUST_PROXY: '10.2.0.0/16, 2001:db8:1::/64',
          SHELF_TLDRAW_LICENSE_KEY: ' fixture \n',
          SHELF_LIVE_SHEETS: 'true',
        }),
      ),
    ).resolves.toMatchObject({
      trustProxy: ['10.2.0.0/16', '2001:db8:1::/64'],
      boardEnabled: true,
      tldrawLicenseKey: 'fixture',
      sheetsEnabled: true,
    });
    await expect(
      loadShelfServerConfig(environment({ SHELF_TRUST_PROXY: '2' })),
    ).resolves.toMatchObject({ trustProxy: 2 });
    await expect(loadShelfServerConfig(environment({ SHELF_TRUST_PROXY: 'true' }))).rejects.toThrow(
      'SHELF_TRUST_PROXY',
    );
  });

  it('loads live grouping defaults and converts configured durations to milliseconds', async () => {
    await expect(loadShelfServerConfig(environment())).resolves.toMatchObject({
      liveGrouping: { idleMs: 120_000, maxWindowMs: 1_800_000, handoffMs: 15_000 },
      liveAgentPacing: 'auto',
    });
    await expect(
      loadShelfServerConfig(
        environment({
          SHELF_LIVE_IDLE_SECONDS: '3',
          SHELF_LIVE_MAX_GROUP_MINUTES: '4',
          SHELF_LIVE_HANDOFF_SECONDS: '2',
          SHELF_LIVE_AGENT_PACING: 'off',
          SHELF_LIVE_BOARD_ASSET_MAX_BYTES: '1234',
        }),
      ),
    ).resolves.toMatchObject({
      liveGrouping: { idleMs: 3_000, maxWindowMs: 240_000, handoffMs: 2_000 },
      liveAgentPacing: 'off',
      boardAssetMaxBytes: 1_234,
    });
  });

  it.each([
    ['SHELF_LIVE_IDLE_SECONDS', '0'],
    ['SHELF_LIVE_MAX_GROUP_MINUTES', '1.5'],
    ['SHELF_LIVE_HANDOFF_SECONDS', '2147484'],
    ['SHELF_LIVE_AGENT_PACING', 'sometimes'],
    ['SHELF_LIVE_BOARD_ASSET_MAX_BYTES', '0'],
  ])('rejects an invalid %s', async (key, value) => {
    await expect(loadShelfServerConfig(environment({ [key]: value }))).rejects.toThrow(key);
  });

  it('refuses framing when no frame origins are configured', async () => {
    const config = await loadShelfServerConfig(environment());
    expect(config.allowedFrameOrigins).toBeUndefined();
  });

  it.each([
    ['a single origin', 'https://dashboard.example', ['https://dashboard.example']],
    [
      'a space separated list',
      'https://a.example https://b.example',
      ['https://a.example', 'https://b.example'],
    ],
    [
      'a comma separated list',
      'https://a.example, https://b.example',
      ['https://a.example', 'https://b.example'],
    ],
    ['an HTTP loopback origin', 'http://localhost:4000', ['http://localhost:4000']],
    ['a blank value', '   ', undefined],
  ])('loads %s of allowed frame origins', async (_label, value, expected) => {
    const config = await loadShelfServerConfig(environment({ SHELF_ALLOWED_FRAME_ORIGINS: value }));
    expect(config.allowedFrameOrigins).toEqual(expected);
  });

  it('loads a bounded authenticated file upload limit override', async () => {
    await expect(
      loadShelfServerConfig(environment({ SHELF_MAX_FILE_BYTES: '536870912' })),
    ).resolves.toMatchObject({ maxFileBytes: 512 * 1024 * 1024 });
  });

  it('loads a validated runtime web root and renderer public origin', async () => {
    await expect(
      loadShelfServerConfig(
        environment({
          SHELF_WEB_ROOT: '/opt/shelf/web',
          SHELF_RENDERER_PUBLIC_ORIGIN: 'https://renderer.shelf.example.test',
        }),
      ),
    ).resolves.toMatchObject({
      webRoot: '/opt/shelf/web',
      rendererPublicOrigin: 'https://renderer.shelf.example.test',
    });
  });

  it('reads the auth secret from a file and trims only its trailing newline', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shelf-config-'));
    temporaryRoots.push(root);
    const secretFile = join(root, 'auth-secret');
    await writeFile(secretFile, `${'b'.repeat(32)}\n`, { mode: 0o600 });

    const config = await loadShelfServerConfig(
      environment({ SHELF_AUTH_SECRET: undefined, SHELF_AUTH_SECRET_FILE: secretFile }),
    );
    expect(config.auth.secret).toBe('b'.repeat(32));
  });

  it('loads the share signing key independently from a protected file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shelf-config-'));
    temporaryRoots.push(root);
    const keyFile = join(root, 'share-signing-key');
    await writeFile(keyFile, `${'k'.repeat(32)}\n`, { mode: 0o600 });

    const config = await loadShelfServerConfig(
      environment({
        SHELF_SHARE_SIGNING_KEY: undefined,
        SHELF_SHARE_SIGNING_KEY_FILE: keyFile,
      }),
    );
    expect(config.share.signingKey).toBe('k'.repeat(32));
    expect(config.share.signingKey).not.toBe(config.auth.secret);
  });

  it('loads a dedicated privacy key and never derives it from share signing', async () => {
    const config = await loadShelfServerConfig(
      environment({ SHELF_SHARE_SIGNING_KEY: 's'.repeat(32), SHELF_PRIVACY_KEY: 'p'.repeat(32) }),
    );
    expect(config.privacy?.key).toBe('p'.repeat(32));
    expect(config.privacy?.key).not.toBe(config.share.signingKey);
  });

  it('loads the privacy key from a protected file independently', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shelf-config-'));
    temporaryRoots.push(root);
    const keyFile = join(root, 'privacy-key');
    await writeFile(keyFile, `${'p'.repeat(32)}\n`, { mode: 0o600 });

    const config = await loadShelfServerConfig(
      environment({ SHELF_PRIVACY_KEY: undefined, SHELF_PRIVACY_KEY_FILE: keyFile }),
    );
    expect(config.privacy?.key).toBe('p'.repeat(32));
    expect(config.privacy?.key).not.toBe(config.share.signingKey);
  });

  it('accepts loopback HTTP on IPv6', async () => {
    const config = await loadShelfServerConfig(
      environment({ SHELF_AUTH_BASE_URL: 'http://[::1]:3000' }),
    );
    expect(config.auth.baseUrl).toBe('http://[::1]:3000');
  });

  it('rejects contradictory secret sources without echoing either value', async () => {
    const secret = 'secret-canary-that-must-never-be-printed';
    await expect(
      loadShelfServerConfig(
        environment({ SHELF_AUTH_SECRET: secret, SHELF_AUTH_SECRET_FILE: secret }),
      ),
    ).rejects.toThrow('exactly one');
    try {
      await loadShelfServerConfig(
        environment({ SHELF_AUTH_SECRET: secret, SHELF_AUTH_SECRET_FILE: secret }),
      );
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });

  it('requires exactly one independent share signing key source without echoing it', async () => {
    const key = 'share-key-canary-that-must-never-be-printed';
    const invalidEnvironment = environment({
      SHELF_SHARE_SIGNING_KEY: key,
      SHELF_SHARE_SIGNING_KEY_FILE: key,
    });

    await expect(loadShelfServerConfig(invalidEnvironment)).rejects.toThrow('exactly one');
    try {
      await loadShelfServerConfig(invalidEnvironment);
    } catch (error) {
      expect(String(error)).not.toContain(key);
    }
  });

  it('requires exactly one privacy key source without echoing it', async () => {
    const key = 'privacy-key-canary-that-must-never-be-printed';
    const invalidEnvironment = environment({
      SHELF_PRIVACY_KEY: key,
      SHELF_PRIVACY_KEY_FILE: key,
    });

    await expect(loadShelfServerConfig(invalidEnvironment)).rejects.toThrow('exactly one');
    try {
      await loadShelfServerConfig(invalidEnvironment);
    } catch (error) {
      expect(String(error)).not.toContain(key);
    }
  });

  it.each([
    ['invalid installation id', { SHELF_INSTALLATION_ID: '../unsafe' }],
    ['invalid port', { SHELF_PORT: '70000' }],
    ['public plain HTTP auth URL', { SHELF_AUTH_BASE_URL: 'http://shelf.example.test' }],
    ['empty host', { SHELF_HOST: '' }],
    ['auth URL path', { SHELF_AUTH_BASE_URL: 'https://shelf.example.test/unsafe' }],
    ['renderer URL path', { SHELF_RENDERER_PUBLIC_ORIGIN: 'https://renderer.example/path' }],
    [
      'renderer hostname shared with Shelf',
      { SHELF_RENDERER_PUBLIC_ORIGIN: 'https://shelf.example.test:3001' },
    ],
    ['empty web root', { SHELF_WEB_ROOT: '' }],
    ['frame origin path', { SHELF_ALLOWED_FRAME_ORIGINS: 'https://dashboard.example/embed' }],
    ['public plain HTTP frame origin', { SHELF_ALLOWED_FRAME_ORIGINS: 'http://dashboard.example' }],
    ['frame origin credentials', { SHELF_ALLOWED_FRAME_ORIGINS: 'https://user:pass@a.example' }],
    [
      'one invalid frame origin among valid ones',
      { SHELF_ALLOWED_FRAME_ORIGINS: 'https://a.example http://b.example' },
    ],
    ['zero file limit', { SHELF_MAX_FILE_BYTES: '0' }],
    ['negative file limit', { SHELF_MAX_FILE_BYTES: '-1' }],
    ['noninteger file limit', { SHELF_MAX_FILE_BYTES: '12.5' }],
    ['unsafe file limit', { SHELF_MAX_FILE_BYTES: '9007199254740992' }],
    ['file limit over maximum', { SHELF_MAX_FILE_BYTES: String(MAX_CONFIGURED_FILE_BYTES + 1) }],
  ])('rejects %s', async (_label, overrides) => {
    await expect(loadShelfServerConfig(environment(overrides))).rejects.toBeInstanceOf(Error);
  });
});
