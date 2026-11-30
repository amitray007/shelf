import { expect, test } from '@playwright/test';

test('Latest visitors receive agent commits and a pinned visitor sees only the sealed document', async ({
  page,
  context,
  request,
}) => {
  const { origin, artifactId, token, latest, protectedLatest, pinned } = JSON.parse(
    process.env.SHELF_LIVE_BROWSER_FIXTURE ?? '{}',
  ) as Record<'origin' | 'artifactId' | 'token' | 'latest' | 'protectedLatest' | 'pinned', string>;
  const protectedPage = await context.newPage();
  const sealedPage = await context.newPage();
  const pinnedConnections: string[] = [];
  const pinnedTicketRequests: string[] = [];
  sealedPage.on('websocket', (socket) => pinnedConnections.push(socket.url()));
  sealedPage.on('request', (entry) => {
    if (entry.url().endsWith('/live/tickets')) pinnedTicketRequests.push(entry.url());
  });
  await Promise.all([
    page.goto(latest),
    protectedPage.goto(protectedLatest),
    sealedPage.goto(pinned),
  ]);
  for (const visitor of [page, protectedPage, sealedPage]) {
    await expect(visitor.getByText('Read-only', { exact: true })).toBeVisible();
    await expect(visitor.getByRole('document', { name: 'Document' })).toHaveText('First draft');
  }
  await expect(sealedPage.getByText('Sealed revision', { exact: true })).toBeVisible();

  const requestUpdate = request.post(`${origin}/api/v1/live/artifacts/${artifactId}/edits`, {
    headers: { authorization: `Bearer ${token}` },
    data: {
      liveType: 'doc',
      idempotencyKey: 'browser-update',
      status: 'Editing the draft',
      operations: [
        {
          op: 'replaceText',
          blockId: 'summary',
          search: 'First draft',
          replacement: 'New working draft',
        },
      ],
    },
  });
  const collaborators = page.getByRole('list', { name: 'Present collaborators' });
  const [response] = await Promise.all([
    requestUpdate,
    expect(collaborators.getByText('Editor', { exact: true })).toBeVisible(),
    expect(collaborators.getByText('Editing the draft', { exact: true })).toBeVisible(),
  ]);
  expect(response.status(), await response.text()).toBe(200);
  for (const visitor of [page, protectedPage]) {
    const document = visitor.getByRole('document', { name: 'Document' });
    await expect(document).toHaveText('New working draft');
    await expect(document).toHaveAttribute('contenteditable', 'false');
  }
  const edit = (key: string, operations: unknown[]) =>
    request.post(`${origin}/api/v1/live/artifacts/${artifactId}/edits`, {
      headers: { authorization: `Bearer ${token}` },
      data: { liveType: 'doc', idempotencyKey: key, operations },
    });
  const replace = (replacement: string) => ({
    op: 'replaceText',
    blockId: 'summary',
    search: 'New working draft',
    replacement,
  });
  const batch = [
    {
      op: 'insertBlock',
      blockId: 'note',
      afterBlockId: null,
      block: { type: 'paragraph', content: [{ type: 'text', text: 'Independent note' }] },
    },
    replace('Conflicting draft'),
  ];
  const [winner, conflict] = await Promise.all([
    edit('concurrent-replace', [replace('Winning draft')]),
    edit('concurrent-batch', batch),
  ]);
  expect(winner.status(), await winner.text()).toBe(200);
  expect(conflict.status(), await conflict.text()).toBe(409);
  expect(await conflict.json()).toMatchObject({
    error: { code: 'LIVE_EDIT_CONFLICT', committedProgress: 1 },
  });
  const replay = await edit('concurrent-batch', batch);
  expect(replay.status()).toBe(409);
  expect(await replay.json()).toMatchObject({
    error: { code: 'LIVE_EDIT_CONFLICT', committedProgress: 1 },
  });
  await expect(page.getByRole('document', { name: 'Document' })).toHaveText(
    'Independent noteWinning draft',
  );
  await expect(sealedPage.getByRole('document', { name: 'Document' })).toHaveText('First draft');
  expect(pinnedConnections).toEqual([]);
  expect(pinnedTicketRequests).toEqual([]);
});
