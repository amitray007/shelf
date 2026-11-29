import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';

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
  return page.locator('.data-chart svg text').filter({ hasText: value });
}

test('renders live chart updates and sealed slides, and exports a readable PPTX', async ({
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
      data: { idempotencyKey: randomUUID(), rows: [{ month, orders }] },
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
          slideId: 'orders',
          afterSlideId: null,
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
          slideId: 'summary',
          afterSlideId: 'orders',
          slide: { layout: 'section', content: '# Summary' },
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
    await expect(label(page, 'October')).toBeVisible();
    await expect(label(pinned, 'October')).toBeVisible();
    await push('November', 91);
    await expect(label(page, 'November')).toBeVisible();
    await expect(label(pinned, 'October')).toBeVisible();
    expect((await request.get(`${live}/slots/orders?version=1`, { headers })).ok()).toBe(false);
    expect(sockets).toEqual([]);
    await page.screenshot({ path: info.outputPath('chart-edit.png') });
    await page.getByRole('button', { name: 'Present', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Present slides' });
    await expect(
      dialog.locator('.data-chart svg text').filter({ hasText: 'November' }),
    ).toBeVisible();
    await push('December', 108);
    await expect(
      dialog.locator('.data-chart svg text').filter({ hasText: 'December' }),
    ).toBeVisible();
    await page.screenshot({ path: info.outputPath('chart-present.png') });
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
    assert len(presentation.findall('p:sldIdLst/p:sldId', ns)) == 2
    slide1 = ET.fromstring(deck.read('ppt/slides/slide1.xml'))
    slide2 = ET.fromstring(deck.read('ppt/slides/slide2.xml'))
    assert 'Monthly orders' in ''.join(slide1.itertext())
    assert 'Summary' in ''.join(slide2.itertext())
    assert slide1.find('.//p:pic', ns) is not None
    images = [name for name in deck.namelist() if name.endswith('.png')]
    assert len(images) == 1 and deck.read(images[0]).startswith(b'\\x89PNG\\r\\n\\x1a\\n')
`,
      file,
    ]);
  } finally {
    await pinned.close();
  }
});
