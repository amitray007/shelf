import { expect, type Locator, test } from '@playwright/test';

import { decodeOutgoingFrame } from '../../../connection/yjs.js';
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
  const second = await page.evaluateHandle(renderLiveCaret, { kind: 'human', name: 'Avery' });
  const color = (element: HTMLElement) => element.style.getPropertyValue('--doc-human-color');
  expect(await human.evaluate(color)).not.toBe(await second.evaluate(color));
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

test('updates the existing image when its owned binding arrives', async ({ page, request }) => {
  await request.post('/test/restore', { data: { text: 'Image test' } });
  await page.setExtraHTTPHeaders({ 'x-fixture-actor': 'Mira' });
  await page.goto(memberPath);
  const editor = page.getByRole('textbox', { name: 'Document' });
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await request.post('/test/hold');
  try {
    await editor.press('End');
    await editor.evaluate((element) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/html', '<img src="/fixture-pixel.png" alt="Fixture pixel">');
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true }));
    });
    const image = editor.getByRole('img', { name: 'Fixture pixel' });
    await expect(image).toHaveAttribute('src', '/fixture-pixel.png');
    const original = await image.elementHandle();
    await request.post('/test/release');
    await expect(image).toHaveAttribute(
      'src',
      `/api/v1/live/art_0000000000000000000000/assets/${'a'.repeat(64)}`,
    );
    expect(await original?.evaluate((node) => node.isConnected)).toBe(true);
  } finally {
    await request.post('/test/release');
  }
});

test('recovers from an oversized paste and shows why it was discarded', async ({
  page,
  request,
}) => {
  await request.post('/test/restore', { data: { text: 'Saved before paste' } });
  await page.setExtraHTTPHeaders({ 'x-fixture-actor': 'Mira' });
  await page.goto(memberPath);
  const editor = page.getByRole('textbox', { name: 'Document' });
  const status = page.getByRole('status', { name: 'Connection and save status' });
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await editor.press('End');
  await editor.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', ' Oversized paste'.repeat(70_000));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true }));
  });
  await expect(page.getByRole('alert').filter({ hasText: 'Edit not saved' })).toContainText(
    'The edit exceeds 1 MiB. Paste a smaller section.',
  );
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await content(editor).toBe('Saved before paste');
  await editor.press('End');
  await page.keyboard.insertText(' again');
  await expect(status).toHaveText('Saved');
  await content(editor).toBe('Saved before paste again');
});

test('asks before leaving with unsaved edits and leaves freely once they are saved', async ({
  page,
  request,
}) => {
  await request.post('/test/restore', { data: { text: 'Saved text' } });
  await page.setExtraHTTPHeaders({ 'x-fixture-actor': 'Mira' });
  let dropEdits = false;
  await page.routeWebSocket('**/api/v1/live/connect', (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (
        dropEdits &&
        typeof message !== 'string' &&
        decodeOutgoingFrame(new Uint8Array(message)) === 'edit'
      )
        return;
      server.send(message);
    });
  });
  await page.goto(memberPath);
  const editor = page.getByRole('textbox', { name: 'Document' });
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  dropEdits = true;
  await editor.press('End');
  await page.keyboard.insertText(' tail');
  const status = page.getByRole('status', { name: 'Connection and save status' });
  await expect(status).toHaveText('Saving…');

  const closing = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const unload = await closing;
  expect(unload.type()).toBe('beforeunload');
  await unload.dismiss();

  const livePage = new RegExp(memberPath, 'u');
  const leave = page.getByRole('link', { name: 'Artifacts' }).first();
  const asked = page.waitForEvent('dialog');
  await leave.click({ noWaitAfter: true });
  const question = await asked;
  expect(question.type()).toBe('confirm');
  await question.dismiss();
  await expect(page).toHaveURL(livePage);

  dropEdits = false;
  await request.post('/test/disconnect');
  await expect(status).toHaveText('Saved');
  let questions = 0;
  page.on('dialog', (dialog) => {
    questions += 1;
    void dialog.accept();
  });
  await leave.click();
  await expect(page).not.toHaveURL(livePage);
  expect(questions).toBe(0);
});

test('syncs two editors and a read-only visitor through committed edits and restore', async ({
  browser,
  request,
}, testInfo) => {
  await request.post('/test/restore', { data: { text: 'Original summary' } });
  const left = await browser.newPage({ extraHTTPHeaders: { 'x-fixture-actor': 'Mira' } });
  const right = await browser.newPage({ extraHTTPHeaders: { 'x-fixture-actor': 'Avery' } });
  const visitor = await browser.newPage();
  const pageErrors: Error[] = [];
  const socketUrls: string[] = [];
  let dropNextEdit = false;
  let pauseTicket = false;
  const pendingTicket = Promise.withResolvers<boolean>();
  await left.route('**/api/v1/live/tickets', async (route) => {
    if (pauseTicket) await pendingTicket.promise;
    await route.continue();
  });
  await left.routeWebSocket('**/api/v1/live/connect', (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (
        dropNextEdit &&
        typeof message !== 'string' &&
        decodeOutgoingFrame(new Uint8Array(message)) === 'edit'
      ) {
        dropNextEdit = false;
        return;
      }
      server.send(message);
    });
  });
  for (const page of [left, right, visitor]) {
    page.on('pageerror', (error) => pageErrors.push(error));
    page.on('websocket', (socket) => socketUrls.push(socket.url()));
  }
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
    await expect(visitor.getByRole('toolbar', { name: 'Document formatting' })).toHaveCount(0);
    await expect(status).toHaveText('Connected');
    await expect(left.getByRole('region', { name: 'Artifact content' })).not.toHaveAttribute(
      'tabindex',
    );
    await expect(document).toHaveCSS('box-shadow', 'none');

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
    await expect(
      left.locator('.doc-caret-label').getByText('Avery', { exact: true }),
    ).toBeVisible();
    await expect(
      right.locator('.doc-caret-label').getByText('Mira', { exact: true }),
    ).toBeVisible();
    await shared.click();
    await visitor.keyboard.insertText('Visitor');
    await content(shared).not.toContain('Visitor');

    const agent = request.post('/test/agent');
    const agentCaret = '.doc-caret-agent';
    await Promise.all(
      [left, right].map(async (page) => {
        await expect(page.locator(agentCaret)).toContainText('Release bot');
        await expect(page.locator(agentCaret)).toContainText('Updating the summary');
      }),
    );
    await expect(visitor.locator(agentCaret)).toHaveCount(0);
    await expect(visitor.getByText('Release bot', { exact: true })).toBeVisible();
    await Promise.all(
      [left, right].map((page, index) =>
        page.screenshot({ path: testInfo.outputPath(index === 0 ? 'mira.png' : 'avery.png') }),
      ),
    );
    await left
      .locator(`${agentCaret} .doc-caret-label`)
      .screenshot({ path: testInfo.outputPath('agent.png') });
    expect(await (await agent).json()).toMatchObject({ status: 'complete', committedProgress: 24 });
    await content(shared).toContain('Agent: ok ok');

    dropNextEdit = true;
    await document.press('End');
    await left.keyboard.insertText(' Replay');
    await expect.poll(() => dropNextEdit).toBe(false);
    await content(shared).not.toContain('Replay');
    const original = await document.elementHandle();
    const stage = left.getByRole('region', { name: 'Artifact content' });
    await left.setViewportSize({ width: 1280, height: 340 });
    const scroll = await stage.evaluate((element) => {
      element.scrollTop = 24;
      return element.scrollTop;
    });
    expect(scroll).toBeGreaterThan(0);

    const preDisconnect = (await (await request.get('/test/status')).json()).tickets;
    pauseTicket = true;
    await request.post('/test/disconnect');
    await expect(status).toHaveText('Offline');
    await content(document).toContain('Replay');
    await expect(document).toHaveAttribute('contenteditable', 'false');
    await expect(document).toBeFocused();
    expect(
      Math.abs((await stage.evaluate((element) => element.scrollTop)) - scroll),
    ).toBeLessThanOrEqual(2);
    pendingTicket.resolve(true);
    await expect
      .poll(async () => (await (await request.get('/test/status')).json()).tickets)
      .toBeGreaterThanOrEqual(preDisconnect + 3);
    await content(shared).toContain('Replay');
    await expect(status).toHaveText('Saved');
    await expect(document).toBeFocused();
    expect(
      Math.abs((await stage.evaluate((element) => element.scrollTop)) - scroll),
    ).toBeLessThanOrEqual(2);
    expect(
      await original?.evaluate((node) => node === window.document.querySelector('.doc-content')),
    ).toBe(true);

    const before = (await (await request.get('/test/status')).json()).tickets;
    await request.post('/test/restore');
    await content(document).toBe('Restored summary');
    await content(rightDocument).toBe('Restored summary');
    await content(shared).toBe('Restored summary');
    expect((await (await request.get('/test/status')).json()).tickets).toBeGreaterThanOrEqual(
      before + 3,
    );
    await expect(
      left.getByText('This document was restored to an earlier revision.'),
    ).toBeVisible();
    expect(socketUrls.length).toBeGreaterThanOrEqual(6);
    expect([...new Set(socketUrls)]).toEqual(['ws://127.0.0.1:43881/api/v1/live/connect']);
    expect(pageErrors.map((error) => error.message)).toEqual([]);
  } finally {
    pendingTicket.resolve(true);
    await request.post('/test/release');
    await Promise.all([left.close(), right.close(), visitor.close()]);
  }
});

test('formats blocks and links with a keyboard-operated toolbar', async ({ page, request }) => {
  await request.post('/test/restore', { data: { text: 'Original summary' } });
  page.setDefaultTimeout(8000);
  await page.setExtraHTTPHeaders({ 'x-fixture-actor': 'Mira' });
  await page.goto(memberPath);
  const document = page.getByRole('textbox', { name: 'Document' });
  const toolbar = page.getByRole('toolbar', { name: 'Document formatting' });
  const block = toolbar.getByRole('button', { name: 'Block type: Paragraph' });
  await block.focus();
  await block.press('ArrowRight');
  const bold = toolbar.getByRole('button', { name: 'Bold' });
  await expect(bold).toBeFocused();
  await expect(page.getByText(/^Bold \(.+[+]B\)$/u)).toBeVisible();
  await block.click();
  await page.getByRole('menuitem', { name: /Heading 2/u }).click();
  await expect(document.locator('h2')).toHaveText('Original summary');
  await expect(toolbar.getByRole('button', { name: 'Block type: Heading 2' })).toBeVisible();
  await document.press('End');
  await document.press('ControlOrMeta+k');
  await page.getByRole('textbox', { name: 'Address' }).fill('https://example.com/');
  await page.getByRole('dialog').getByRole('button', { name: 'Add link' }).click();
  await expect(document.locator('a')).toHaveAttribute('href', 'https://example.com/');
  await document.press('End');
  await document.press('ArrowLeft');
  await toolbar.getByRole('button', { name: 'Edit link' }).click();
  await expect(page.getByRole('textbox', { name: 'Address' })).toHaveValue('https://example.com/');
  await page.getByRole('textbox', { name: 'Address' }).fill('https://example.org/');
  await page.getByRole('dialog').getByRole('button', { name: 'Edit link' }).click();
  await expect(document.locator('a')).toHaveAttribute('href', 'https://example.org/');
  await toolbar.getByRole('button', { name: 'Remove link' }).click();
  await expect(document.locator('a')).toHaveCount(0);
});

test('remembers the document scroll position after reload', async ({ page, request }) => {
  await page.setExtraHTTPHeaders({ 'x-fixture-actor': 'Mira' });
  const text = 'A paragraph with enough text to extend the document. '.repeat(1200);
  expect((await request.post('/test/restore', { data: { text } })).ok()).toBe(true);
  await page.goto(memberPath);
  const stage = page.getByRole('region', { name: 'Artifact content' });
  await expect(page.getByRole('textbox', { name: 'Document' })).toBeVisible();
  await stage.evaluate((element) => {
    element.scrollTop = 600;
  });
  await expect.poll(() => stage.evaluate((element) => element.scrollTop)).toBe(600);
  await expect
    .poll(() =>
      stage.evaluate(() => Object.keys(localStorage).some((key) => key.endsWith(':doc:working'))),
    )
    .toBe(true);
  await page.reload();
  await expect.poll(() => stage.evaluate((element) => element.scrollTop)).toBe(600);
});
