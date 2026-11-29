import { expect, type Locator, test } from '@playwright/test';

import { renderLiveCaret } from '../caret.js';

test('renders human and agent caret labels', async ({ page }) => {
  const agent = await page.evaluateHandle(renderLiveCaret, {
    kind: 'agent',
    name: 'Release bot',
    status: 'Updating the summary',
  });
  expect(
    await agent.evaluate((element) => ({
      agent: element.classList.contains('doc-caret-agent'),
      icon: element.querySelector('[role="img"]')?.getAttribute('aria-label'),
      label: element.querySelector('.doc-caret-label')?.textContent,
      status: element.querySelector('.doc-caret-status')?.textContent,
    })),
  ).toEqual({
    agent: true,
    icon: 'Agent',
    label: 'Release botUpdating the summary',
    status: 'Updating the summary',
  });

  const human = await page.evaluateHandle(renderLiveCaret, { kind: 'human', name: 'Mira' });
  expect(await human.evaluate((element) => element.className)).toBe('doc-caret');
  expect(await human.evaluate((element) => element.textContent)).toBe('Mira');
});

const memberPath = '/app/w/workspace/artifacts/art_0000000000000000000000/live';

function content(locator: Locator) {
  return expect.poll(() =>
    locator.evaluate((editor) => {
      const copy = editor.cloneNode(true) as HTMLElement;
      for (const caret of copy.querySelectorAll('.doc-caret')) caret.remove();
      return copy.textContent;
    }),
  );
}

test('syncs two editors and a read-only visitor through committed edits and restore', async ({
  browser,
  request,
}, testInfo) => {
  await request.post('/test/restore', { data: { text: 'Original summary' } });
  const left = await browser.newPage({ extraHTTPHeaders: { 'x-fixture-actor': 'Mira' } });
  const right = await browser.newPage({ extraHTTPHeaders: { 'x-fixture-actor': 'Avery' } });
  const visitor = await browser.newPage();
  const pageErrors: Error[] = [];
  for (const page of [left, right, visitor])
    page.on('pageerror', (error) => pageErrors.push(error));
  const status = left.getByRole('status', { name: 'Connection and save status' });
  const document = left.getByRole('textbox', { name: 'Document' });
  const rightDocument = right.getByRole('textbox', { name: 'Document' });
  const shared = visitor.locator('.doc-content');

  try {
    await Promise.all([
      left.goto(memberPath),
      right.goto(memberPath),
      visitor.goto('/test/share/DOCVISITOR01'),
    ]);
    await content(document).toBe('Original summary');
    await content(rightDocument).toBe('Original summary');
    await content(shared).toBe('Original summary');
    await expect(shared).toHaveAttribute('contenteditable', 'false');
    await expect(visitor.getByRole('group', { name: 'Document formatting' })).toHaveCount(0);
    await expect(status).toHaveText('Connected');

    await request.post('/test/hold');
    await document.press('End');
    await left.keyboard.insertText(' Mira');
    await expect
      .poll(async () => (await (await request.get('/test/status')).json()).entered)
      .toBe(true);
    await expect(status).toHaveText('Saving…');
    await content(shared).toBe('Original summary');
    await request.post('/test/release');
    await expect(status).toHaveText('Saved');
    await content(shared).toContain('Mira');

    await rightDocument.press('End');
    await right.keyboard.insertText(' Avery');
    await content(document).toContain('Avery');
    await content(shared).toContain('Avery');
    await shared.click();
    await visitor.keyboard.insertText('Visitor');
    await content(shared).not.toContain('Visitor');

    const agent = request.post('/test/agent');
    const agentCaret = '.doc-caret-agent';
    await Promise.all(
      [left, right, visitor].map(async (page) => {
        await expect(page.locator(agentCaret)).toContainText('Release bot');
        await expect(page.locator(agentCaret)).toContainText('Updating the summary');
      }),
    );
    await Promise.all(
      [left, right].map((page, index) =>
        page.screenshot({ path: testInfo.outputPath(index === 0 ? 'mira.png' : 'avery.png') }),
      ),
    );
    expect(await (await agent).json()).toMatchObject({ status: 'complete', committedProgress: 24 });
    await content(shared).toContain('Agent: ok ok');

    const preDisconnect = (await (await request.get('/test/status')).json()).tickets;
    await request.post('/test/disconnect');
    await expect(status).toHaveText('Offline');
    await content(document).toContain('Agent: ok ok');
    await expect
      .poll(async () => (await (await request.get('/test/status')).json()).tickets)
      .toBeGreaterThanOrEqual(preDisconnect + 3);

    const before = (await (await request.get('/test/status')).json()).tickets;
    await request.post('/test/restore');
    await content(document).toBe('Restored summary');
    await content(rightDocument).toBe('Restored summary');
    await content(shared).toBe('Restored summary');
    expect((await (await request.get('/test/status')).json()).tickets).toBeGreaterThanOrEqual(
      before + 3,
    );
    expect(pageErrors.map((error) => error.message)).toEqual([]);
  } finally {
    await request.post('/test/release');
    await Promise.all([left.close(), right.close(), visitor.close()]);
  }
});
