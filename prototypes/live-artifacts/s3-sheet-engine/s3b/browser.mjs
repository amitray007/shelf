import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { chromium } from 'playwright-core';

const engines = ['iron', 'formualizer', 'xlcalc', 'univer'];
const usesWasm = (engine) => ['iron', 'formualizer'].includes(engine);
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const relaxed = url.pathname.startsWith('/wasm/');
  const prefix = relaxed ? '/wasm/' : '/strict/';
  const filename = url.pathname.slice(prefix.length);
  response.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'" + (relaxed ? " 'wasm-unsafe-eval'" : ''));
  if (!filename) return response.end('<!doctype html><title>S3b benchmark</title>');
  if (!/^[a-z]+\.(worker\.js|wasm)$/.test(filename)) {
    response.statusCode = 404;
    return response.end();
  }
  try {
    const bytes = await readFile(new URL(`../.s3b/${filename}`, import.meta.url));
    response.setHeader('Content-Type', filename.endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
    response.end(bytes);
  } catch {
    response.statusCode = 404;
    response.end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const browser = await chromium.launch({
  executablePath: process.env.S3B_CHROME ?? '/usr/bin/google-chrome',
  headless: true,
});

async function run(engine, count, relax, round) {
  const page = await browser.newPage();
  const client = await page.context().newCDPSession(page);
  let workerSession;
  let resolveHeap;
  client.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
    if (targetInfo.type === 'worker') workerSession = sessionId;
  });
  client.on('Target.receivedMessageFromTarget', ({ message }) => {
    const result = JSON.parse(message);
    if (result.id === 1) resolveHeap?.(result.result ?? { error: result.error });
  });
  try {
    await client.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false });
    const path = relax ? 'wasm' : 'strict';
    await page.goto(`http://127.0.0.1:${server.address().port}/${path}/`);
    const timing = await page.evaluate(({ engine, count }) => new Promise((resolve) => {
      const worker = new Worker(`./${engine}.worker.js`, { type: 'module' });
      const finish = (value) => { clearTimeout(timeout); resolve(value); };
      const timeout = setTimeout(() => finish({ error: 'worker timed out' }), 30_000);
      worker.onmessage = ({ data }) => finish(data);
      worker.onerror = ({ message }) => finish({ error: message || 'worker failed to start' });
      worker.postMessage(count);
    }), { engine, count });
    let heap;
    if (!timing.error && workerSession) {
      const reply = new Promise((resolve) => { resolveHeap = resolve; });
      await client.send('Target.sendMessageToTarget', {
        sessionId: workerSession, message: JSON.stringify({ id: 1, method: 'Runtime.getHeapUsage' }),
      });
      let timeout;
      try {
        heap = await Promise.race([reply, new Promise((resolve) => {
          timeout = setTimeout(() => resolve({ error: 'worker heap request timed out' }), 3000);
        })]);
      } finally {
        clearTimeout(timeout);
      }
    }
    console.log(JSON.stringify({ engine, count, path, round, ...timing, heap }));
    if (typeof round === 'number' && (
      timing.before !== String(count / 100 + 1) || timing.after !== String(count / 100 + 9) ||
      !Number.isFinite(heap?.usedSize)
    )) throw new Error(`Invalid measurement for ${engine}, ${count} cells`);
  } finally {
    await page.close();
  }
}

try {
  if (process.argv[2] === 'smoke') {
    for (const engine of engines.filter((engine) => !process.argv[3] || process.argv[3] === engine)) {
      await run(engine, 20_000, false, 'strict-smoke');
      if (usesWasm(engine)) await run(engine, 20_000, true, 'wasm-smoke');
    }
  } else {
    for (let round = 0; round <= 5; round++) {
      for (const count of [20_000, 100_000]) {
        for (let offset = 0; offset < engines.length; offset++) {
          const engine = engines[(round + offset) % engines.length];
          await run(engine, count, usesWasm(engine), round);
        }
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}
