import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test, type APIRequestContext } from '@playwright/test';

const artifactId = 'art_0000000000000000000000';
const path = `/app/w/workspace/artifacts/${artifactId}/live`;
const live = `/api/v1/live/artifacts/${artifactId}`;
const agent = { 'x-fixture-actor': 'Release bot' };
const visitorPath = '/test/share/SLIDEVISIT01';

async function edit(request: APIRequestContext, idempotencyKey: string, operations: unknown) {
  return request.post(`${live}/edits`, {
    headers: agent,
    data: { liveType: 'slides', idempotencyKey, operations, status: 'Preparing the deck' },
  });
}

test('round-trips slide operations through the durable engine', async ({ request }) => {
  expect((await request.post('/test/restore')).ok()).toBe(true);
  const operations = [
    { op: 'addSlide', slideId: 'b', afterSlideId: 'summary', slide: { content: '# Roadmap' } },
    {
      op: 'updateSlide',
      slideId: 'summary',
      slide: {
        layout: 'title',
        content: [
          { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Overview' }] },
        ],
      },
    },
    { op: 'moveSlide', slideId: 'b', afterSlideId: null },
  ];
  const key = randomUUID();
  const first = await edit(request, key, operations);
  expect(first.ok(), await first.text()).toBe(true);
  expect(await first.json()).toMatchObject({ committedProgress: 3 });
  const replay = await edit(request, key, operations);
  expect(await replay.json()).toEqual(await first.json());
  const markdown = async () =>
    (await (await request.get(`${live}/content?format=markdown`, { headers: agent })).json())
      .content;
  expect(await markdown()).toBe('# Roadmap\n\n---\n\n# Overview');
  const json = await (await request.get(`${live}/content`, { headers: agent })).json();
  expect(json.content.content[1].attrs).toMatchObject({ slideId: 'summary', layout: 'title' });
  const removed = await edit(request, randomUUID(), [{ op: 'deleteSlide', slideId: 'b' }]);
  expect(removed.ok()).toBe(true);
  expect(await markdown()).toBe('# Overview');
  expect(await (await edit(request, key, operations)).json()).toEqual(await first.json());
});

test('syncs two owners and a visitor with agent presence, reordering, and presentation', async ({
  browser,
  request,
}) => {
  expect((await request.post('/test/restore')).ok()).toBe(true);
  const left = await browser.newPage({ extraHTTPHeaders: { 'x-fixture-actor': 'Mira' } });
  const right = await browser.newPage({ extraHTTPHeaders: { 'x-fixture-actor': 'Avery' } });
  const visitor = await browser.newPage();
  const errors: Error[] = [];
  for (const page of [left, right, visitor]) page.on('pageerror', (error) => errors.push(error));
  try {
    await Promise.all([left.goto(path), right.goto(path), visitor.goto(visitorPath)]);
    const ownerCanvas = left.getByRole('textbox', { name: 'Slide canvas' });
    const rightCanvas = right.getByRole('textbox', { name: 'Slide canvas' });
    const visitorCanvas = visitor.getByRole('document', { name: 'Slide canvas' });
    await expect(ownerCanvas).toHaveAttribute('contenteditable', 'true');
    await expect(rightCanvas).toHaveAttribute('contenteditable', 'true');
    await expect(visitorCanvas).toHaveAttribute('contenteditable', 'false');
    await expect(visitor.getByRole('button', { name: 'Add slide' })).toHaveCount(0);
    await expect(ownerCanvas).toContainText('Original summary');
    await ownerCanvas.getByText('Original summary').click();
    await left.keyboard.press('End');
    await left.keyboard.insertText(' updated');
    await expect(rightCanvas).toContainText('Original summary updated');
    await expect(visitorCanvas).toContainText('Original summary updated');
    await expect(left.getByLabel('Connection and save status')).toHaveText('Saved');
    const addition = edit(request, randomUUID(), [
      {
        op: 'addSlide',
        slideId: 'roadmap',
        afterSlideId: 'summary',
        slide: {
          layout: 'section',
          content: '# Roadmap\n\nQ1 milestones',
        },
      },
    ]);
    await expect(left.locator('.doc-caret-agent .doc-caret-status')).toHaveText(
      'Preparing the deck',
    );
    expect((await addition).ok()).toBe(true);
    const roadmap = left.getByRole('button', { name: /Slide \d: Roadmap/u });
    const opening = left.getByRole('button', { name: /Slide \d: Original summary updated/u });
    await expect(right.getByRole('button', { name: 'Slide 2: Roadmap' })).toBeVisible();
    await roadmap.dragTo(opening);
    await expect(right.getByRole('button', { name: 'Slide 1: Roadmap' })).toBeVisible();
    await roadmap.press('Alt+ArrowDown');
    await expect(right.getByRole('button', { name: 'Slide 2: Roadmap' })).toBeVisible();
    await expect(visitor.getByRole('button', { name: 'Slide 2: Roadmap' })).toBeVisible();
    await left.getByRole('button', { name: 'Layout: Title and body' }).click();
    await left.getByRole('menuitem', { name: 'Two columns' }).click();
    await expect(ownerCanvas.locator('.shelf-slide:not([hidden])')).toHaveAttribute(
      'data-layout',
      'two-column',
    );
    await left.getByRole('button', { name: 'Delete slide' }).click();
    await left
      .getByRole('dialog', { name: 'Delete slide?' })
      .getByRole('button', { name: 'Cancel' })
      .click();
    await expect(opening).toBeVisible();

    const download = left.waitForEvent('download');
    await left.getByRole('button', { name: 'Export deck' }).click();
    await left.getByRole('menuitem', { name: 'Export HTML' }).click();
    const exported = await download;
    expect(exported.suggestedFilename()).toBe('shelf-deck.html');
    const html = await readFile(await exported.path(), 'utf8');
    expect(html).toMatch(/<h1(?: [^>]*)?>Roadmap<\/h1>/u);
    expect(html).toContain('href="#slide-2"');
    expect(html).toContain("default-src 'none'");
    await visitor.getByRole('button', { name: 'Present', exact: true }).click();
    const dialog = visitor.getByRole('dialog', { name: 'Present slides' });
    await expect(dialog).toContainText('Original summary updated');
    await visitor.keyboard.press('ArrowRight');
    await expect(dialog.getByRole('heading', { name: 'Roadmap' })).toBeVisible();
    await visitor.keyboard.press('ArrowLeft');
    await expect(dialog).toContainText('Original summary updated');
    await visitor.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(errors).toEqual([]);
  } finally {
    await Promise.all([left.close(), right.close(), visitor.close()]);
  }
});

test('remembers a visitor’s slide and opens the slide named in a link', async ({
  page,
  request,
}) => {
  expect((await request.post('/test/restore')).ok()).toBe(true);
  const added = await edit(request, randomUUID(), [
    {
      op: 'addSlide',
      slideId: 'roadmap',
      afterSlideId: 'summary',
      slide: { content: '# Roadmap' },
    },
  ]);
  expect(added.ok()).toBe(true);
  const activeSlide = page.locator('.slides-canvas .shelf-slide:not([hidden])');
  await page.goto(visitorPath);
  await page.getByRole('button', { name: 'Slide 2: Roadmap' }).click();
  await expect(activeSlide).toContainText('Roadmap');
  await expect(page).toHaveURL(/#slide=roadmap$/u);
  await page.reload();
  await expect(activeSlide).toContainText('Roadmap');
  await page.goto('about:blank');
  await page.goto(visitorPath);
  await expect(activeSlide).toContainText('Roadmap');

  await page.goto(`${visitorPath}#slide=summary`);
  await expect(activeSlide).toContainText('Original summary');
  await page.goto(`${visitorPath}#slide=missing`);
  await expect(activeSlide).toContainText('Original summary');
  await expect(page).toHaveURL(/#slide=summary$/u);
});
