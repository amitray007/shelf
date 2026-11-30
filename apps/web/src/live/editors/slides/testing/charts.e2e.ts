import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import axe from 'axe-core';

const exec = promisify(execFile);
const cwd = resolve(import.meta.dirname, '../../../../../../..');
const headers = { authorization: `Bearer ${process.env.SHELF_TOKEN ?? ''}` };
const origin = 'http://127.0.0.1:43891';
const slot = {
  slotName: 'orders',
  mode: 'replace',
  retainVersions: 1,
  schema: {
    type: 'object',
    required: ['month', 'orders'],
    additionalProperties: false,
    properties: { month: { type: 'string' }, orders: { type: 'integer' } },
  },
};

function label(page: Page, value: string) {
  return page
    .locator('.slides-canvas .shelf-slide:not([hidden]) .data-chart svg text')
    .filter({ hasText: value });
}

test('renders and exports live and sealed charts, and exports a readable PPTX', async ({
  page,
  request,
  browser,
}, info) => {
  const created = await request.post('/api/v1/live/artifacts', {
    headers,
    data: {
      liveType: 'slides',
      workspaceId: 'workspace-main',
      title: 'Monthly orders',
      description: 'Slides chart browser fixture',
      slots: [slot],
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { artifactId } = (await created.json()) as { artifactId: string };
  const live = `/api/v1/live/artifacts/${artifactId}`;
  async function push(month: string, orders: number) {
    const response = await request.post(`${live}/slots/orders/versions`, {
      headers,
      data: {
        idempotencyKey: randomUUID(),
        rows: [
          { month: 'August', orders: 37 },
          { month: 'September', orders: 54 },
          { month, orders },
        ],
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
  }
  await push('October', 62);
  const edit = await request.post(`${live}/edits`, {
    headers,
    data: {
      liveType: 'slides',
      idempotencyKey: randomUUID(),
      operations: [
        {
          op: 'addSlide',
          slideId: 'summary',
          afterSlideId: null,
          slide: { layout: 'section', content: '# Summary' },
        },
        {
          op: 'addSlide',
          slideId: 'orders',
          afterSlideId: 'summary',
          slide: {
            layout: 'chart',
            content: [
              {
                type: 'heading',
                attrs: { level: 1 },
                content: [{ type: 'text', text: 'Monthly orders' }],
              },
              {
                type: 'chart',
                attrs: {
                  slot: 'orders',
                  spec: {
                    mark: 'bar',
                    encoding: {
                      x: { field: 'month', type: 'nominal' },
                      y: { field: 'orders', type: 'quantitative' },
                    },
                  },
                },
              },
            ],
          },
        },
        {
          op: 'addSlide',
          slideId: 'next-steps',
          afterSlideId: 'orders',
          slide: { layout: 'title-and-body', content: '# Next steps\n\nReview the monthly trend.' },
        },
      ],
    },
  });
  expect(edit.ok(), await edit.text()).toBe(true);
  const checkpoint = await request.post(`${live}/checkpoint`, { headers });
  expect(checkpoint.ok(), await checkpoint.text()).toBe(true);
  const { revisionId: checkpointId } = (await checkpoint.json()) as { revisionId: string | null };
  const revisionId =
    checkpointId ??
    (await (async () => {
      const current = await request.get(`/api/v1/artifacts/${artifactId}`, { headers });
      expect(current.ok(), await current.text()).toBe(true);
      const { latestRevision } = (await current.json()) as {
        latestRevision: { revisionId: string };
      };
      return latestRevision.revisionId;
    })());
  expect(revisionId).toMatch(/^rev_[A-Za-z0-9_-]{22}$/u);
  const share = await request.post(
    `/api/v1/workspaces/workspace-main/artifacts/${artifactId}/shares`,
    {
      headers: { ...headers, 'idempotency-key': randomUUID() },
      data: { accessType: 'public', target: { mode: 'pinned', revisionId } },
    },
  );
  expect(share.ok(), await share.text()).toBe(true);
  const result = (await share.json()) as { publicCode?: string; share?: { publicCode: string } };
  const code = result.share?.publicCode ?? result.publicCode;
  expect(code).toBeTruthy();
  const session = await page.request.post('/api/auth/sign-in/email', {
    headers: { origin },
    data: { email: 'owner@example.test', password: 'slides-browser-fixture-password' },
  });
  expect(session.ok(), await session.text()).toBe(true);
  const pinned = await browser.newPage();
  try {
    const sockets: string[] = [];
    pinned.on('websocket', (socket) => sockets.push(socket.url()));
    await page.goto(`/app/w/workspace-main/artifacts/${artifactId}/live`);
    await pinned.goto(`/s/${code}`);
    for (const viewer of [page, pinned]) {
      await viewer.getByRole('button', { name: 'Slide 2: Monthly orders' }).click();
    }
    await expect(label(page, 'October')).toBeVisible();
    await expect(label(pinned, 'October')).toBeVisible();
    await push('November', 91);
    await expect(label(page, 'November')).toBeVisible();
    await expect(label(pinned, 'October')).toBeVisible();
    expect((await request.get(`${live}/slots/orders?version=1`, { headers })).ok()).toBe(false);
    expect(sockets).toEqual([]);
    const canvas = page.getByRole('textbox', { name: 'Slide canvas' });
    await canvas.getByRole('heading', { name: 'Monthly orders' }).click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' by month');
    await expect(canvas).toContainText('Monthly orders by month');
    await expect(page.getByLabel('Connection and save status')).toHaveText('Saved');
    await expect(page.locator('.slides-thumbnail')).toHaveCount(3);
    await expect(
      page.locator('.slides-thumbnail .data-chart svg text').filter({ hasText: 'November' }),
    ).toBeVisible();
    const frame = page.locator('.slides-canvas .slides-frame');
    const chart = frame.locator('.shelf-slide:not([hidden]) .data-chart svg');
    await page.setViewportSize({ width: 1440, height: 900 });
    const slideSize = await frame.boundingBox();
    const chartSize = await chart.boundingBox();
    if (!slideSize || !chartSize) throw new Error('Slide frame or chart was hidden.');
    expect(slideSize.width / slideSize.height).toBeCloseTo(16 / 9, 2);
    expect(chartSize.y + chartSize.height).toBeLessThanOrEqual(slideSize.y + slideSize.height);
    await page.screenshot({ path: info.outputPath('deck-editor.png') });
    await page.evaluate(axe.source);
    const { violations } = await page.evaluate(() => axe.run('.slides-editor'));
    expect(
      violations.filter(({ impact }) => impact === 'critical' || impact === 'serious'),
    ).toEqual([]);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(frame).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await page.screenshot({ path: info.outputPath('deck-narrow.png') });
    await page.setViewportSize({ width: 1440, height: 900 });
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export deck' }).click();
    await page.getByRole('menuitem', { name: 'Export PPTX' }).click();
    expect((await download).suggestedFilename()).toBe('shelf-deck.pptx');
    const htmlDownload = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export deck' }).click();
    await page.getByRole('menuitem', { name: 'Export HTML' }).click();
    const workingHtml = await readFile(await (await htmlDownload).path(), 'utf8');
    const chartImage = /<img alt="Chart" src="(data:image\/png;base64,[^"]+)"/u;
    const workingChart = workingHtml.match(chartImage)?.[1];
    expect(/<h1>Monthly orders by month<\/h1>/u.test(workingHtml)).toBe(true);
    expect(workingChart).toBeDefined();
    const newerCheckpoint = await request.post(`${live}/checkpoint`, { headers });
    expect(newerCheckpoint.ok(), await newerCheckpoint.text()).toBe(true);
    const current = await request.get(`/api/v1/artifacts/${artifactId}`, { headers });
    expect(current.ok(), await current.text()).toBe(true);
    expect((await current.json()).latestRevision.revisionId).not.toBe(revisionId);
    const sealed = await page.context().newPage();
    try {
      await sealed.goto(`/app/w/workspace-main/artifacts/${artifactId}`);
      await sealed.getByRole('tab', { name: 'History' }).click();
      const revision = sealed.getByRole('listitem').filter({
        has: sealed.getByText(revisionId, { exact: true }),
      });
      await revision.getByRole('button', { name: 'View', exact: true }).click();
      const exportLink = sealed.getByRole('link', { name: 'Export HTML' });
      await expect(exportLink).toHaveAttribute(
        'href',
        `${live}/export?format=html&revisionId=${revisionId}`,
      );
      const sealedDownload = sealed.waitForEvent('download');
      await exportLink.click();
      const sealedHtml = await readFile(await (await sealedDownload).path(), 'utf8');
      const sealedChart = sealedHtml.match(chartImage)?.[1];
      expect(/<h1>Monthly orders<\/h1>/u.test(sealedHtml)).toBe(true);
      expect(sealedChart).toBeDefined();
      expect(sealedChart === workingChart).toBe(false);
    } finally {
      await sealed.close();
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: 'Present', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Present slides' });
    await expect(
      dialog.locator('.data-chart svg text').filter({ hasText: 'November' }),
    ).toBeVisible();
    await push('December', 108);
    await expect(
      dialog.locator('.data-chart svg text').filter({ hasText: 'December' }),
    ).toBeVisible();
    await expect(dialog.getByLabel('Slide number')).toHaveText('2 / 3');
    await page.screenshot({ path: info.outputPath('present-mode.png') });
    await dialog.getByRole('button', { name: 'Next slide' }).click();
    await expect(dialog.getByRole('heading', { name: 'Next steps' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    const file = info.outputPath('deck.pptx');
    const exported = await exec(
      process.execPath,
      [
        'apps/cli/dist/index.js',
        'live',
        'export',
        '--artifact',
        artifactId,
        '--format',
        'pptx',
        '--output',
        file,
      ],
      { cwd },
    );
    expect(JSON.parse(exported.stdout)).toMatchObject({
      mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    });
    await exec('python3', [
      '-c',
      `
import sys
from zipfile import ZipFile
from xml.etree import ElementTree as ET
with ZipFile(sys.argv[1]) as deck:
    assert deck.testzip() is None
    presentation = ET.fromstring(deck.read('ppt/presentation.xml'))
    ns = {'p': 'http://schemas.openxmlformats.org/presentationml/2006/main'}
    assert len(presentation.findall('p:sldIdLst/p:sldId', ns)) == 3
    slide1 = ET.fromstring(deck.read('ppt/slides/slide1.xml'))
    slide2 = ET.fromstring(deck.read('ppt/slides/slide2.xml'))
    assert 'Monthly orders by month' in ''.join(slide2.itertext())
    assert 'Summary' in ''.join(slide1.itertext())
    assert slide2.find('.//p:pic', ns) is not None
    images = [name for name in deck.namelist() if name.endswith('.png')]
    assert len(images) == 1 and deck.read(images[0]).startswith(b'\\x89PNG\\r\\n\\x1a\\n')
`,
      file,
    ]);
  } finally {
    await pinned.close();
  }
});
