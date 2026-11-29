import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { registerWebApp } from '../src/web-app.js';

const roots: string[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('production web application boundary', () => {
  it('serves share routes and immutable assets with a renderer-bounded document policy', async () => {
    const faviconIco = await readFile(new URL('../../web/public/favicon.ico', import.meta.url));
    const root = await mkdtemp(join(tmpdir(), 'shelf-web-root-'));
    roots.push(root);
    await mkdir(join(root, 'assets'));
    await writeFile(join(root, 'index.html'), '<!doctype html><title>shelf</title>');
    await writeFile(
      join(root, 'favicon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Shelf</title></svg>',
    );
    await writeFile(join(root, 'favicon.ico'), faviconIco);
    await writeFile(join(root, 'assets', 'app.js'), 'export {};');
    await writeFile(join(root, 'assets', 'sheet-worker-123.js'), 'export {};');
    const app = Fastify();
    apps.push(app);
    await registerWebApp(app, {
      root,
      rendererOrigin: 'https://renderer.shelf.example',
      origin: 'https://shelf.example:9443',
      sheetEditorWasm: true,
    });
    await app.ready();

    const document = await app.inject({ method: 'GET', url: '/s/shr_test' });
    const dashboard = await app.inject({
      method: 'GET',
      url: '/app/w/workspace-main/artifacts/art_test',
    });
    const sheet = await app.inject('/app/w/workspace-main/artifacts/art_test/live/sheet');
    const asset = await app.inject({ method: 'GET', url: '/assets/app.js' });
    const worker = await app.inject('/assets/sheet-worker-123.js');
    const favicon = await app.inject({ method: 'GET', url: '/favicon.svg' });
    const faviconIcoResponse = await app.inject({ method: 'GET', url: '/favicon.ico' });
    const faviconIcoWithVersion = await app.inject({
      method: 'GET',
      url: '/favicon.ico?v=bracket-2',
    });
    const unknownApi = await app.inject({ method: 'GET', url: '/api/v1/unknown' });

    expect(document.statusCode).toBe(200);
    expect(document.body).toContain('<title>shelf</title>');
    expect(document.headers['cache-control']).toBe('no-store, no-transform');
    expect(document.headers['referrer-policy']).toBe('no-referrer');
    expect(document.headers['content-security-policy']).toContain(
      'frame-src https://renderer.shelf.example',
    );
    expect(document.headers['content-security-policy']).toContain(
      "form-action 'self' https://renderer.shelf.example",
    );
    expect(document.headers['content-security-policy']).toContain(
      "img-src 'self' https://api.dicebear.com data: blob:",
    );
    expect(document.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(dashboard.statusCode).toBe(200);
    expect(dashboard.headers['content-security-policy']).toContain(
      "connect-src 'self' wss://shelf.example:9443;",
    );
    expect(document.headers['content-security-policy']).not.toContain('wasm-unsafe-eval');
    expect(dashboard.headers['content-security-policy']).not.toContain('wasm-unsafe-eval');
    expect(sheet.headers['content-security-policy']).toContain(
      "script-src 'self' 'wasm-unsafe-eval';",
    );
    expect(dashboard.headers['cache-control']).toBe('no-store, no-transform');
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['content-security-policy']).toBeUndefined();
    expect(worker.headers['content-security-policy']).toContain(
      "script-src 'self' 'wasm-unsafe-eval'",
    );
    expect(asset.headers['cache-control']).toContain('immutable');
    expect(favicon.statusCode).toBe(200);
    expect(favicon.headers['content-type']).toContain('image/svg+xml');
    expect(favicon.headers['cache-control']).toBe('public, max-age=86400');
    expect(favicon.headers['x-content-type-options']).toBe('nosniff');
    expect(favicon.body).toContain('<title>Shelf</title>');
    for (const icon of [faviconIcoResponse, faviconIcoWithVersion]) {
      expect(icon.statusCode).toBe(200);
      expect(icon.headers['content-type']).toContain('image/vnd.microsoft.icon');
      expect(icon.headers['cache-control']).toBe('public, max-age=86400');
      expect(icon.headers['x-content-type-options']).toBe('nosniff');
      expect(icon.rawPayload).toEqual(faviconIco);
    }
    expect(unknownApi.statusCode).toBe(404);
    expect(unknownApi.headers['content-type']).toContain('application/json');
  });

  it('names the configured origins allowed to frame the document', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shelf-web-root-'));
    roots.push(root);
    await mkdir(join(root, 'assets'));
    await writeFile(join(root, 'index.html'), '<!doctype html><title>shelf</title>');
    await writeFile(
      join(root, 'favicon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Shelf</title></svg>',
    );
    const app = Fastify();
    apps.push(app);
    await registerWebApp(app, {
      root,
      allowedFrameOrigins: ['https://dashboard.example', 'https://other.example'],
    });
    await app.ready();

    const document = await app.inject({ method: 'GET', url: '/s/shr_test' });

    expect(document.statusCode).toBe(200);
    expect(document.headers['content-security-policy']).toContain(
      'frame-ancestors https://dashboard.example https://other.example',
    );
    expect(document.headers['content-security-policy']).toContain("form-action 'self';");
    expect(document.headers['content-security-policy']).toContain("frame-src 'none';");
    expect(document.headers['content-security-policy']).not.toContain("frame-ancestors 'none'");
  });

  it('keeps refusing framing when the configured origin list is empty', async () => {
    const root = await mkdtemp(join(tmpdir(), 'shelf-web-root-'));
    roots.push(root);
    await mkdir(join(root, 'assets'));
    await writeFile(join(root, 'index.html'), '<!doctype html><title>shelf</title>');
    await writeFile(
      join(root, 'favicon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Shelf</title></svg>',
    );
    const app = Fastify();
    apps.push(app);
    await registerWebApp(app, { root, allowedFrameOrigins: [] });
    await app.ready();

    const document = await app.inject({ method: 'GET', url: '/s/shr_test' });

    expect(document.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });
});
