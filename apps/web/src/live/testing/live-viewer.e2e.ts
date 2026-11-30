import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import axe from 'axe-core';

import { artifactId, dashboardSession, workspaceId } from '../../../e2e/fixtures.js';

const screenshotDirectory = fileURLToPath(
  new URL('../../../test-results/live-shell/', import.meta.url),
);

test('renders the shell, collaborators, and read-only editor in the browser', async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/src/live/testing/fixture.html');
  const stage = page.getByRole('region', { name: 'Artifact content' });
  await expect(stage.getByText('Preview unavailable')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'November revenue and forecast' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Present collaborators' })).toContainText(
    'Nina Singh',
  );
  await expect(page.getByText('Updating the revenue table')).toBeVisible();
  await expect(page.getByRole('status', { name: 'Connection and save status' })).toHaveText(
    'Saved',
  );

  await mkdir(screenshotDirectory, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({ path: `${screenshotDirectory}/${testInfo.project.name}-desktop.png` });
  for (const [width, height] of [
    [768, 1024],
    [720, 450],
    [390, 844],
    [320, 800],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await expect(page.getByText('Updating the revenue table')).toBeVisible();
  }
  await page.screenshot({ path: `${screenshotDirectory}/${testInfo.project.name}-narrow.png` });
  await page.keyboard.press('Tab');
  await expect(stage).toBeFocused();

  await page.addScriptTag({ content: axe.source });
  const { violations } = await page.evaluate(() => axe.run());
  expect(violations.filter(({ impact }) => impact === 'critical' || impact === 'serious')).toEqual(
    [],
  );
});

test('opens the dashboard live artifact route from live metadata', async ({ page }) => {
  await page.route('**/api/v1/dashboard/session', (route) =>
    route.fulfill({ json: dashboardSession }),
  );
  await page.route(`**/api/v1/artifacts/${artifactId}`, (route) =>
    route.fulfill({
      json: { artifactId, workspaceId, name: 'Forecast', kind: 'live', liveType: 'sheet' },
    }),
  );
  await page.route('**/api/v1/live/tickets', (route) => route.fulfill({ status: 503 }));
  await page.goto(`/app/w/${workspaceId}/artifacts/${artifactId}/live`);
  await expect(page.getByRole('heading', { name: 'Forecast' })).toBeVisible();
  await expect(page.getByRole('status', { name: 'Connection and save status' })).toHaveText(
    'Offline',
  );
  await expect(page.getByText('Sheet unavailable while offline.')).toBeVisible();
});

interface Chunk {
  readonly imports?: readonly string[];
  readonly dynamicImports?: readonly string[];
}

function staticImports(manifest: Record<string, Chunk>, entry: string) {
  const included = new Set<string>();
  function visit(key: string) {
    if (included.has(key)) return;
    included.add(key);
    for (const dependency of manifest[key]?.imports ?? []) visit(dependency);
  }
  visit(entry);
  return included;
}

test('keeps the live shell and editor outside the initial and file/folder entry graphs', async () => {
  const source = await readFile(
    new URL('../../../dist/.vite/manifest.json', import.meta.url),
    'utf8',
  );
  const manifest = JSON.parse(source) as Record<string, Chunk>;
  const shell = 'src/live/live-route.tsx';
  const editors = [
    'src/live/editors/slides/entry.ts',
    'src/live/editors/sheet/editor.tsx',
    'src/live/editors/data/editor.tsx',
    'src/live/editors/board/editor.tsx',
  ];
  expect(manifest['index.html']?.dynamicImports).toContain(shell);
  const initialImports = staticImports(manifest, 'index.html');
  const shellImports = staticImports(manifest, shell);
  const shellDynamicImports = [...shellImports]
    .filter((key) => !initialImports.has(key))
    .flatMap((key) => manifest[key]?.dynamicImports ?? []);
  for (const editor of editors) {
    expect(shellDynamicImports).toContain(editor);
    expect(shellImports.has(editor)).toBe(false);
  }
  for (const entry of [
    'index.html',
    'src/viewer-page.tsx',
    'src/dashboard/artifact-page.tsx',
    'src/preview-page.tsx',
  ]) {
    expect(manifest[entry]).toBeDefined();
    const included = staticImports(manifest, entry);
    expect(included.has(shell)).toBe(false);
    for (const editor of editors) expect(included.has(editor)).toBe(false);
  }
});
