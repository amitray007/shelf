#!/usr/bin/env node

import { pathToFileURL } from 'node:url';
import { createHtmlPreviewSettingsService } from '@shelf/core';
import {
  createRendererRuntime,
  deriveFolderSessionKey,
  loadRendererConfig,
  type RendererRuntime,
} from '@shelf/renderer';
import { installationIdFromEnvironment } from './environment.js';

import { createShelfPersistence } from './persistence.js';
import { shelfPersistenceConfigFromEnv } from './persistence-env.js';
import { loadShareSigningKey, type ShelfServerEnvironment } from './server-config.js';
import { createHmacShareSecurityCodecs } from './share-capability.js';

export interface RendererCliRuntime {
  env: ShelfServerEnvironment;
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
  onSignal: (signal: NodeJS.Signals, listener: () => void) => void;
  setExitCode: (code: number) => void;
  createRuntime?: typeof createRendererRuntime;
}

export async function runShelfRenderer(
  providedRuntime: RendererCliRuntime | undefined = undefined,
): Promise<number> {
  const runtime: RendererCliRuntime =
    providedRuntime === undefined
      ? {
          env: process.env,
          stdout: (chunk) => process.stdout.write(chunk),
          stderr: (chunk) => process.stderr.write(chunk),
          onSignal: (signal, listener) => process.once(signal, listener),
          setExitCode: (code) => {
            process.exitCode = code;
          },
        }
      : providedRuntime;
  let renderer: RendererRuntime | undefined;
  let closePersistence: (() => Promise<void>) | undefined;
  try {
    const rendererConfig = loadRendererConfig(runtime.env);
    const persistenceConfig = shelfPersistenceConfigFromEnv(runtime.env);
    const shareSigningKey = await loadShareSigningKey(runtime.env);
    const securityCodecs = createHmacShareSecurityCodecs(shareSigningKey);
    const persistence = createShelfPersistence(persistenceConfig);
    let closePromise: Promise<void> | undefined;
    closePersistence = () => {
      closePromise ??= persistence.close();
      return closePromise;
    };
    const createRuntime = runtime.createRuntime ?? createRendererRuntime;
    renderer = await createRuntime(rendererConfig, {
      readTrustedResourceOrigins: createHtmlPreviewSettingsService({
        installationId: installationIdFromEnvironment(runtime.env),
        appOrigin: rendererConfig.appOrigin,
        repository: persistence.htmlPreviewSettingsRepository,
        ...(rendererConfig.trustedResourceOrigins === undefined
          ? {}
          : { defaultTrustedResourceOrigins: rendererConfig.trustedResourceOrigins }),
      }).read,
      shares: persistence.shareRepository,
      viewerSessionTokenCodec: securityCodecs.viewerSession,
      revisions: persistence.revisionRepository,
      folders: persistence.revisionRepository,
      contentReader: persistence.contentReader,
      folderSessionKey: deriveFolderSessionKey(shareSigningKey),
      ready: () => persistence.ready(),
      close: closePersistence,
    });
    const address = await renderer.start();
    const activeRenderer = renderer;
    runtime.stdout(`${JSON.stringify({ status: 'started', address })}\n`);
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      // oxlint-disable-next-line promise/prefer-catch -- The rejection handler must run only when the original promise rejects.
      void activeRenderer.close().then(
        () => runtime.setExitCode(0),
        () => {
          runtime.stderr(
            `${JSON.stringify({ error: { code: 'SHUTDOWN_FAILED', message: 'Shelf renderer shutdown failed.' } })}\n`,
          );
          runtime.setExitCode(1);
        },
      );
    };
    runtime.onSignal('SIGINT', stop);
    runtime.onSignal('SIGTERM', stop);
    return 0;
  } catch {
    await renderer?.close().catch(() => undefined);
    if (renderer === undefined) await closePersistence?.().catch(() => undefined);
    runtime.stderr(
      `${JSON.stringify({ error: { code: 'STARTUP_FAILED', message: 'Shelf renderer failed to start.' } })}\n`,
    );
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runShelfRenderer();
}
