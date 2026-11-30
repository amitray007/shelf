import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium, webkit } from '@playwright/test';

const requireApi = createRequire(new URL('../../../../api/package.json', import.meta.url));
const { Pool } = requireApi('pg');
const postgres = process.env.SHELF_TEST_POSTGRES_URL;
if (!postgres) throw new Error('Set SHELF_TEST_POSTGRES_URL to a test PostgreSQL server.');

if (![chromium, webkit].every((engine) => existsSync(engine.executablePath()))) {
  throw new Error('Install Chromium and WebKit with playwright install chromium webkit.');
}

const suites = {
  shell: ['src/live/testing/playwright.config.ts'],
  doc: ['src/live/editors/doc/testing/playwright.config.ts', 'DOC', 'shelf_u7b_'],
  slides: ['src/live/editors/slides/testing/playwright.config.ts', 'SLIDES', 'shelf_u10_'],
  sheet: ['src/live/editors/sheet/testing/playwright.config.ts', 'SHEETS', 'shelf_u11_'],
  board: [],
  dashboard: [],
  data: [],
};
const selected = process.argv.slice(2);
const names = selected.length ? selected : Object.keys(suites);
for (const name of names) {
  if (!Object.hasOwn(suites, name)) throw new Error(`Unknown live browser suite: ${name}`);
}

function run(args, env = process.env) {
  const result = spawnSync('pnpm', args, { env, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status === 0;
}

function runDashboardFixture(name) {
  const directory = mkdtempSync(join(tmpdir(), 'shelf-browser-reports-'));
  const report = join(directory, 'vitest.json');
  const filter = `^${name} browser proof`;
  try {
    const passed = run([
      '-w',
      'test',
      'apps/api/test/live-dashboard.integration.test.ts',
      '-t',
      filter,
      '--reporter=default',
      '--reporter=json',
      `--outputFile=${report}`,
    ]);
    if (!passed) return false;
    if (JSON.parse(readFileSync(report, 'utf8')).numPassedTests > 0) return true;
    console.error(`No live browser tests ran for filter: ${filter}`);
    return false;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function runSuite(name) {
  if (name === 'board') {
    return run(['-w', 'test', 'apps/web/src/live/editors/board/testing/board.browser.test.mjs']);
  }
  if (name === 'dashboard' || name === 'data') return runDashboardFixture(name);
  const [config, fixture, prefix] = suites[name];
  const args = ['exec', 'playwright', 'test', '--config', config];
  const env = { ...process.env, SHELF_BROWSER_PREBUILT: '1' };
  if (!fixture) {
    const shell = run(args, env);
    const sealed = run(['-w', 'test', 'apps/api/test/live-sealed-views.integration.test.ts'], {
      ...env,
      SHELF_LIVE_BROWSER: '1',
    });
    return shell && sealed;
  }

  const database = prefix + randomBytes(8).toString('hex');
  const pool = new Pool({ connectionString: postgres });
  const url = new URL(postgres);
  url.pathname = `/${database}`;
  try {
    await pool.query(`create database ${database}`);
    const passed = run(args, { ...env, [`SHELF_TEST_LIVE_${fixture}_DATABASE`]: url.href });
    return name === 'slides' ? runDashboardFixture('slides charts') && passed : passed;
  } finally {
    try {
      await pool.query(`drop database if exists ${database} with (force)`);
    } finally {
      await pool.end();
    }
  }
}

if (!run(['-w', 'build'])) process.exit(1);
for (const name of names) {
  console.log(`\nLive browser suite: ${name}`);
  if (!(await runSuite(name))) process.exitCode = 1;
}
