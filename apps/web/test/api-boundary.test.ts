import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearViewerCaches,
  createViewerCommentReply,
  createViewerCommentThread,
  establishProtectedSession,
  loadPublicClientConfig,
  loadViewerComments,
  loadViewerFileBytes,
  loadViewerFolderEntries,
  loadViewerFolderEntryBytes,
  loadViewerFolderPage,
  MAX_VIEWER_CACHED_BYTES,
  PublicShareUnavailableError,
  resolveViewerShare,
  updateViewerCommentPost,
  updateViewerCommentThread,
  ViewerCommentRevisionMismatchError,
  viewerShareActionUrl,
  viewerSharePreviewUrl,
} from '../src/api.js';
import {
  capabilityStorageKey,
  IncompleteShareLinkError,
  protectedSessionIdStorageKey,
  protectedViewerTokenStorageKey,
} from '../src/capability.js';
import type { FolderShareResolution } from '../src/share-types.js';
import { loadViewerPayload, viewerLoader } from '../src/viewer-loader.js';
import { updateViewerThreadUrl } from '../src/viewer-page.js';

const SHARE_ID = `shr_${'a'.repeat(22)}`;
const SECRET = 'S'.repeat(43);
const REVISION_ID = `rev_${'c'.repeat(22)}`;
const PUBLIC_CODE = 'AbCdEf0123_-';
const TOKEN = `${'v'.repeat(24)}.${'s'.repeat(43)}`;
const SESSION_ID = '123e4567-e89b-42d3-a456-426614174000';
const NEW_SESSION_ID = '223e4567-e89b-42d3-a456-426614174000';

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}

function folderResolution(): FolderShareResolution {
  return {
    apiVersion: 'v1',
    shareId: SHARE_ID,
    accessType: 'protected',
    target: { mode: 'latest' },
    expiresAt: null,
    artifact: { artifactId: `art_${'b'.repeat(22)}`, kind: 'folder', name: 'idea' },
    revision: {
      revisionId: REVISION_ID,
      revisionNumber: 1,
      createdAt: '2026-08-18T12:00:00.000Z',
      kind: 'folder',
      rootName: 'idea',
      byteCount: 12,
      fileCount: 2,
    },
    action: { type: 'tree', path: `/api/v1/public/shares/${SHARE_ID}/tree` },
  };
}

function folderPage(items: readonly Record<string, unknown>[], nextCursor: string | null) {
  return {
    apiVersion: 'v1',
    revisionId: REVISION_ID,
    contentHash: `sha256:${'a'.repeat(64)}`,
    byteCount: 12,
    fileCount: 2,
    items,
    nextCursor,
  };
}

afterEach(() => {
  clearViewerCaches();
  vi.unstubAllGlobals();
});

describe('viewer content boundary', () => {
  it('reuses file and folder bytes only within the same share session and revision', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('image bytes'));
    vi.stubGlobal('fetch', fetch);
    const authority = {
      accessType: 'protected' as const,
      shareId: SHARE_ID,
      sessionId: SESSION_ID,
      token: TOKEN,
    };
    const folder = folderResolution();
    const file = {
      ...folder,
      artifact: { ...folder.artifact, kind: 'file' as const },
      revision: {
        ...folder.revision,
        kind: 'file' as const,
        mediaType: 'image/png',
        originalFileName: 'photo.png',
      },
      action: { type: 'content' as const, path: `/api/v1/public/shares/${SHARE_ID}/content` },
    };
    await loadViewerFileBytes(file, authority);
    await loadViewerFileBytes(file, authority);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      revisionId: REVISION_ID,
    });
    await loadViewerFolderEntryBytes(folder, authority, 'photo.png');
    await loadViewerFolderEntryBytes(folder, authority, 'photo.png');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({
      revisionId: REVISION_ID,
    });
    await loadViewerFolderEntryBytes(
      folder,
      { ...authority, sessionId: 'another-session' },
      'photo.png',
    );
    await loadViewerFolderEntryBytes(
      { ...folder, revision: { ...folder.revision, revisionId: `rev_${'x'.repeat(22)}` } },
      authority,
      'photo.png',
    );
    expect(fetch).toHaveBeenCalledTimes(4);
    await loadViewerFileBytes(
      {
        ...file,
        accessType: 'public',
        publicCode: PUBLIC_CODE,
        action: { type: 'content', path: `/api/v1/public/links/${PUBLIC_CODE}/content` },
      },
      { accessType: 'public', publicCode: PUBLIC_CODE },
    );
    expect(fetch.mock.calls[4]?.[0]).toBe(
      `/api/v1/public/links/${PUBLIC_CODE}/content?revisionId=${REVISION_ID}`,
    );
  });

  it('opens the folder after its first page and reuses pages on a revision revisit', async () => {
    const resolution = folderResolution();
    const authority = {
      accessType: 'protected' as const,
      shareId: SHARE_ID,
      sessionId: SESSION_ID,
      token: TOKEN,
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(resolution))
      .mockResolvedValueOnce(
        Response.json(folderPage([{ path: 'docs', kind: 'directory' }], 'next-page')),
      )
      .mockResolvedValueOnce(Response.json(folderPage([{ path: 'more', kind: 'directory' }], null)))
      .mockResolvedValueOnce(Response.json(resolution));
    vi.stubGlobal('fetch', fetch);
    const reference = { accessType: 'protected' as const, shareId: SHARE_ID };
    const payload = await loadViewerPayload(reference, authority, undefined, undefined);
    expect(payload).toMatchObject({ kind: 'folder' });
    expect(payload).not.toHaveProperty('entries');
    // The first page starts before the view mounts.
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(loadViewerFolderPage(resolution, authority)).resolves.toMatchObject({
      nextCursor: 'next-page',
      items: [{ path: 'docs', kind: 'directory' }],
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    if (payload.kind !== 'folder') throw new Error('Expected a folder');
    const onEntries = vi.fn();
    await loadViewerFolderEntries(resolution, authority, undefined, {
      entries: [{ path: 'docs', kind: 'directory' }],
      cursor: 'next-page',
      onEntries,
    });
    expect(onEntries).toHaveBeenCalledWith([
      { path: 'docs', kind: 'directory' },
      { path: 'more', kind: 'directory' },
    ]);
    await loadViewerPayload(reference, authority, undefined, undefined);
    await loadViewerFolderEntries(resolution, authority);
    // Authorization is refreshed; immutable tree pages are reused.
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('returns folder details while the prefetched first page is still loading', async () => {
    const resolution = folderResolution();
    let releaseTree!: (response: Response) => void;
    const tree = new Promise<Response>((resolve) => {
      releaseTree = resolve;
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(resolution))
      .mockReturnValueOnce(tree);
    vi.stubGlobal('fetch', fetch);
    await expect(
      loadViewerPayload(
        { accessType: 'protected', shareId: SHARE_ID },
        { accessType: 'protected', shareId: SHARE_ID, sessionId: SESSION_ID, token: TOKEN },
        undefined,
        undefined,
      ),
    ).resolves.toMatchObject({ kind: 'folder' });
    expect(fetch).toHaveBeenCalledTimes(2);
    releaseTree(Response.json(folderPage([], null)));
    await loadViewerFolderPage(resolution, {
      accessType: 'protected',
      shareId: SHARE_ID,
      sessionId: SESSION_ID,
      token: TOKEN,
    });
  });

  it('caches successful public config briefly without caching failures', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        Response.json({ apiVersion: 'v1', rendererOrigin: 'https://renderer.shelf.test' }),
      )
      .mockResolvedValueOnce(Response.json({ apiVersion: 'v1', rendererOrigin: null }));
    vi.stubGlobal('fetch', fetch);
    await expect(loadPublicClientConfig()).resolves.toEqual({});
    const config = await loadPublicClientConfig();
    await expect(loadPublicClientConfig()).resolves.toEqual(config);
    expect(fetch).toHaveBeenCalledTimes(2);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    try {
      await expect(loadPublicClientConfig()).resolves.toEqual({});
    } finally {
      now.mockRestore();
    }
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('starts public renderer config before a cold HTML share resolves', async () => {
    const resolution = {
      apiVersion: 'v1',
      shareId: SHARE_ID,
      accessType: 'public',
      publicCode: PUBLIC_CODE,
      target: { mode: 'latest' },
      expiresAt: null,
      artifact: { artifactId: `art_${'b'.repeat(22)}`, kind: 'file', name: 'page.html' },
      revision: {
        revisionId: REVISION_ID,
        revisionNumber: 1,
        createdAt: '2026-08-19T00:00:00.000Z',
        kind: 'file',
        originalFileName: 'page.html',
        mediaType: 'text/html',
        byteCount: 10,
      },
      action: { type: 'content', path: `/api/v1/public/links/${PUBLIC_CODE}/content` },
    };
    let releaseResolution!: () => void;
    const pendingResolution = new Promise<Response>((resolve) => {
      releaseResolution = () => resolve(Response.json(resolution));
    });
    const fetch = vi.fn<typeof globalThis.fetch>((url) => {
      if (url === '/api/v1/public/config') {
        return Promise.resolve(
          Response.json({ apiVersion: 'v1', rendererOrigin: 'https://renderer.shelf.test' }),
        );
      }
      if (url === `/api/v1/public/links/${PUBLIC_CODE}/resolve`) return pendingResolution;
      throw new Error(`Unexpected request: ${String(url)}`);
    });
    vi.stubGlobal('fetch', fetch);

    const loading = viewerLoader({
      params: { shareRef: PUBLIC_CODE },
      request: new Request(`https://shelf.test/s/${PUBLIC_CODE}`),
    } as never);
    try {
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        '/api/v1/public/config',
        `/api/v1/public/links/${PUBLIC_CODE}/resolve`,
      ]);
    } finally {
      releaseResolution();
    }
    await expect(loading).resolves.toMatchObject({
      kind: 'file',
      rendererOrigin: 'https://renderer.shelf.test',
    });
  });

  it('builds preview URLs without bearer tokens or capability secrets', () => {
    const protectedAuthority = {
      accessType: 'protected' as const,
      shareId: SHARE_ID,
      sessionId: SESSION_ID,
      token: TOKEN,
    };
    const protectedUrl = viewerSharePreviewUrl(
      {
        ...folderResolution(),
        revision: { ...folderResolution().revision },
      },
      protectedAuthority,
      'docs/report.pdf',
    );
    expect(protectedUrl).toBe(
      `/api/v1/public/shares/${SHARE_ID}/tree/content/preview?revisionId=${REVISION_ID}&path=docs%2Freport.pdf`,
    );
    expect(protectedUrl).not.toContain(TOKEN);
    expect(protectedUrl).not.toContain(SECRET);

    const publicResolution = {
      ...folderResolution(),
      accessType: 'public' as const,
      publicCode: PUBLIC_CODE,
      action: { type: 'tree' as const, path: `/api/v1/public/links/${PUBLIC_CODE}/tree` },
    };
    expect(
      viewerSharePreviewUrl(
        publicResolution,
        { accessType: 'public', publicCode: PUBLIC_CODE },
        'a.wav',
      ),
    ).toBe(
      `/api/v1/public/links/${PUBLIC_CODE}/tree/content/preview?revisionId=${REVISION_ID}&path=a.wav`,
    );
  });

  it('carries shared-history revision selection without putting capabilities in URLs', () => {
    const resolution = {
      ...folderResolution(),
      revisionAccess: 'shared-history' as const,
      latestRevision: {
        revisionId: `rev_${'d'.repeat(22)}`,
        revisionNumber: 2,
        createdAt: '2026-08-18T13:00:00.000Z',
      },
    };
    const protectedAuthority = {
      accessType: 'protected' as const,
      shareId: SHARE_ID,
      sessionId: SESSION_ID,
      token: TOKEN,
    };
    expect(viewerShareActionUrl(resolution, protectedAuthority)).toBe(
      `/api/v1/public/shares/${SHARE_ID}/tree`,
    );
    expect(viewerSharePreviewUrl(resolution, protectedAuthority, 'docs/report.pdf')).toBe(
      `/api/v1/public/shares/${SHARE_ID}/tree/content/preview?revisionId=${REVISION_ID}&path=docs%2Freport.pdf`,
    );

    const publicResolution = {
      ...resolution,
      accessType: 'public' as const,
      publicCode: PUBLIC_CODE,
      action: { type: 'tree' as const, path: `/api/v1/public/links/${PUBLIC_CODE}/tree` },
    };
    expect(
      viewerShareActionUrl(publicResolution, { accessType: 'public', publicCode: PUBLIC_CODE }),
    ).toBe(`/api/v1/public/links/${PUBLIC_CODE}/tree?revisionId=${REVISION_ID}`);
    expect(
      viewerSharePreviewUrl(
        publicResolution,
        { accessType: 'public', publicCode: PUBLIC_CODE },
        'a.wav',
      ),
    ).toBe(
      `/api/v1/public/links/${PUBLIC_CODE}/tree/content/preview?revisionId=${REVISION_ID}&path=a.wav`,
    );
  });

  it('projects a Latest revision race as an actionable review error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        Response.json(
          {
            error: {
              code: 'INVALID_REQUEST',
              message: 'The comment request is invalid.',
              retryable: false,
              details: [
                {
                  field: 'revisionId',
                  reason: 'must match the revision rendered by the shared link',
                },
              ],
            },
          },
          { status: 400 },
        ),
      ),
    );
    const error = await createViewerCommentThread({
      resolution: folderResolution(),
      authority: {
        accessType: 'protected',
        shareId: SHARE_ID,
        sessionId: SESSION_ID,
        token: TOKEN,
      },
      visitorToken: 'V'.repeat(43),
      displayName: 'A reviewer',
      anchor: { revisionId: REVISION_ID, kind: 'file' },
      body: 'Keep this draft.',
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ViewerCommentRevisionMismatchError);
    expect((error as Error).message).toContain('draft is still here');
    expect((error as Error).message).toContain('re-anchor');
  });

  it('updates the thread query while preserving the protected capability hash', () => {
    expect(updateViewerThreadUrl(`/s/${SHARE_ID}?mode=source#${SECRET}`, 'thread_1')).toBe(
      `/s/${SHARE_ID}?mode=source&thread=thread_1#${SECRET}`,
    );
    expect(updateViewerThreadUrl(`/s/${SHARE_ID}?mode=source&thread=thread_1#${SECRET}`, '')).toBe(
      `/s/${SHARE_ID}?mode=source#${SECRET}`,
    );
  });

  it('keeps visitor credentials in anonymous comment request bodies', async () => {
    const visitorToken = 'V'.repeat(43);
    const thread = {
      threadId: 'thread_1',
      workspaceId: 'workspace_1',
      artifactId: `art_${'b'.repeat(22)}`,
      shareId: SHARE_ID,
      revisionId: REVISION_ID,
      visibility: 'shared',
      anchor: { revisionId: REVISION_ID, kind: 'file' },
      anchorStatus: 'exact',
      resolvedAt: null,
      createdAt: '2026-08-18T12:00:00.000Z',
      updatedAt: '2026-08-18T12:00:00.000Z',
      permissions: { canReply: true, canResolve: true, canReopen: false },
      posts: [
        {
          postId: 'post_1',
          threadId: 'thread_1',
          body: 'Keep this line.',
          author: { kind: 'visitor', participantId: 'visitor_1', displayName: 'A reviewer' },
          permissions: { canEdit: true, canDelete: true, canModerate: false },
          createdAt: '2026-08-18T12:00:00.000Z',
          editedAt: null,
          deletedAt: null,
          hiddenAt: null,
        },
      ],
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ items: [thread], nextCursor: null }))
      .mockResolvedValueOnce(Response.json(thread, { status: 201 }))
      .mockResolvedValueOnce(Response.json(thread.posts[0], { status: 201 }))
      .mockResolvedValueOnce(Response.json(thread))
      .mockResolvedValueOnce(Response.json(thread.posts[0]))
      .mockResolvedValueOnce(Response.json(thread.posts[0]));
    vi.stubGlobal('fetch', fetch);
    const resolution = folderResolution();
    const authority = {
      accessType: 'protected' as const,
      shareId: SHARE_ID,
      sessionId: SESSION_ID,
      token: TOKEN,
    };
    const context = { resolution, authority, visitorToken, displayName: 'A reviewer' };

    await expect(loadViewerComments(context)).resolves.toMatchObject({
      items: [thread],
      nextCursor: null,
    });
    await createViewerCommentThread({
      ...context,
      anchor: { revisionId: REVISION_ID, kind: 'file' },
      body: 'Keep this line.',
    });
    await createViewerCommentReply({ ...context, threadId: 'thread_1', body: 'Agreed.' });
    await updateViewerCommentThread({ ...context, threadId: 'thread_1', status: 'resolve' });
    await updateViewerCommentPost({
      ...context,
      postId: 'post_1',
      action: 'edit',
      body: 'Edited.',
    });
    await updateViewerCommentPost({ ...context, postId: 'post_1', action: 'delete' });

    expect(fetch.mock.calls.map(([input]) => input)).toEqual([
      `/api/v1/public/shares/${SHARE_ID}/comments/query`,
      `/api/v1/public/shares/${SHARE_ID}/comments/threads`,
      `/api/v1/public/shares/${SHARE_ID}/comments/threads/thread_1/replies`,
      `/api/v1/public/shares/${SHARE_ID}/comments/threads/thread_1`,
      `/api/v1/public/shares/${SHARE_ID}/comments/posts/post_1`,
      `/api/v1/public/shares/${SHARE_ID}/comments/posts/post_1`,
    ]);
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual([
      'POST',
      'POST',
      'POST',
      'PATCH',
      'PATCH',
      'PATCH',
    ]);
    for (const [, init] of fetch.mock.calls) {
      expect(String(init?.body)).toContain(visitorToken);
      expect(String(init?.body)).toContain(TOKEN);
      expect(String(init?.body)).not.toContain('http');
    }
    expect(JSON.parse(String(fetch.mock.calls[4]?.[1]?.body))).toMatchObject({
      action: 'edit',
      body: 'Edited.',
    });
    expect(JSON.parse(String(fetch.mock.calls[5]?.[1]?.body))).toMatchObject({ action: 'delete' });
  });

  it('rejects malformed comment post responses instead of trusting partial shapes', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json({ postId: 'post_1' }, { status: 201 }))
        .mockResolvedValueOnce(
          Response.json({ postId: 'post_1', threadId: 'thread_1', permissions: {} }),
        ),
    );
    const context = {
      resolution: {
        ...folderResolution(),
        accessType: 'public' as const,
        publicCode: PUBLIC_CODE,
        action: { type: 'tree' as const, path: `/api/v1/public/links/${PUBLIC_CODE}/tree` },
      },
      authority: {
        accessType: 'public' as const,
        publicCode: PUBLIC_CODE,
      },
      visitorToken: 'V'.repeat(43),
      displayName: 'A reviewer',
    };

    await expect(
      createViewerCommentReply({ ...context, threadId: 'thread_1', body: 'Reply' }),
    ).rejects.toBeInstanceOf(PublicShareUnavailableError);
    await expect(
      updateViewerCommentPost({ ...context, postId: 'post_1', action: 'delete' }),
    ).rejects.toBeInstanceOf(PublicShareUnavailableError);
  });

  it('does not buffer HTML source before the isolated renderer requests it', async () => {
    const resolution = {
      apiVersion: 'v1',
      shareId: SHARE_ID,
      accessType: 'protected',
      target: { mode: 'latest' },
      expiresAt: null,
      artifact: {
        artifactId: `art_${'b'.repeat(22)}`,
        kind: 'file',
        name: 'interactive.html',
      },
      revision: {
        revisionId: `rev_${'c'.repeat(22)}`,
        revisionNumber: 1,
        createdAt: '2026-08-18T12:00:00.000Z',
        kind: 'file',
        originalFileName: 'interactive.html',
        mediaType: 'text/html',
        byteCount: 128,
      },
      action: {
        type: 'content',
        path: `/api/v1/public/shares/${SHARE_ID}/content`,
      },
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(resolution));
    vi.stubGlobal('fetch', fetch);

    const payload = await loadViewerPayload(
      { accessType: 'protected', shareId: SHARE_ID },
      { accessType: 'protected', shareId: SHARE_ID, sessionId: SESSION_ID, token: TOKEN },
      undefined,
      'https://renderer.shelf.example/',
    );

    expect(payload).toMatchObject({ kind: 'file', needsBytes: false });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toBe(`/api/v1/public/shares/${SHARE_ID}/resolve`);
  });

  it('retains the isolated renderer origin for HTML entries in folder shares', async () => {
    const resolution = folderResolution();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(resolution))
      .mockResolvedValueOnce(
        Response.json(
          folderPage(
            [
              {
                path: 'site/index.html',
                kind: 'file',
                mediaType: 'text/html',
                contentHash: `sha256:${'b'.repeat(64)}`,
                byteCount: 128,
              },
            ],
            null,
          ),
        ),
      );
    vi.stubGlobal('fetch', fetch);

    const authority = {
      accessType: 'protected' as const,
      shareId: SHARE_ID,
      sessionId: SESSION_ID,
      token: TOKEN,
    };
    await expect(
      loadViewerPayload(
        { accessType: 'protected', shareId: SHARE_ID },
        authority,
        undefined,
        'https://renderer.shelf.example/',
      ),
    ).resolves.toMatchObject({
      kind: 'folder',
      rendererOrigin: 'https://renderer.shelf.example/',
    });
    await expect(loadViewerFolderPage(resolution, authority)).resolves.toMatchObject({
      items: [expect.objectContaining({ path: 'site/index.html', mediaType: 'text/html' })],
    });
  });

  it('does not buffer download-only bytes before the user requests them', async () => {
    const resolution = {
      apiVersion: 'v1',
      shareId: SHARE_ID,
      accessType: 'protected',
      target: { mode: 'latest' },
      expiresAt: null,
      artifact: {
        artifactId: `art_${'b'.repeat(22)}`,
        kind: 'file',
        name: 'document.pdf',
      },
      revision: {
        revisionId: `rev_${'c'.repeat(22)}`,
        revisionNumber: 1,
        createdAt: '2026-08-18T12:00:00.000Z',
        kind: 'file',
        originalFileName: 'document.pdf',
        mediaType: 'application/pdf',
        byteCount: 10_000_000,
      },
      action: {
        type: 'content',
        path: `/api/v1/public/shares/${SHARE_ID}/content`,
      },
    };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(resolution));
    vi.stubGlobal('fetch', fetch);

    await expect(
      loadViewerPayload(
        { accessType: 'protected', shareId: SHARE_ID },
        { accessType: 'protected', shareId: SHARE_ID, sessionId: SESSION_ID, token: TOKEN },
        undefined,
        undefined,
      ),
    ).resolves.toMatchObject({
      kind: 'file',
      needsBytes: false,
      previewUrl: `/api/v1/public/shares/${SHARE_ID}/content/preview?revisionId=${REVISION_ID}`,
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('returns file details before content and unrelated renderer config are ready', async () => {
    const resolution = {
      apiVersion: 'v1',
      shareId: SHARE_ID,
      accessType: 'protected',
      target: { mode: 'latest' },
      expiresAt: null,
      artifact: { artifactId: `art_${'b'.repeat(22)}`, kind: 'file', name: 'notes.md' },
      revision: {
        revisionId: REVISION_ID,
        revisionNumber: 1,
        createdAt: '2026-08-19T00:00:00.000Z',
        kind: 'file',
        originalFileName: 'notes.md',
        mediaType: 'text/markdown',
        byteCount: 500,
      },
      action: { type: 'content', path: `/api/v1/public/shares/${SHARE_ID}/content` },
    };
    let releaseContent!: (response: Response) => void;
    const content = new Promise<Response>((resolve) => {
      releaseContent = resolve;
    });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(resolution))
      .mockReturnValueOnce(content);
    vi.stubGlobal('fetch', fetch);
    const rendererConfig = new Promise<{ rendererOrigin?: string }>(() => {});

    const payload = await loadViewerPayload(
      { accessType: 'protected', shareId: SHARE_ID },
      { accessType: 'protected', shareId: SHARE_ID, sessionId: SESSION_ID, token: TOKEN },
      undefined,
      rendererConfig,
    );
    expect(payload).toMatchObject({ kind: 'file', needsBytes: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    if (payload.kind !== 'file') throw new Error('Expected a file');
    releaseContent(new Response('notes'));
    await loadViewerFileBytes(payload.resolution, payload.authority);
    // The file view joins the early request.
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not speculatively load a file larger than the byte cache', async () => {
    const resolution = {
      apiVersion: 'v1',
      shareId: SHARE_ID,
      accessType: 'protected',
      target: { mode: 'latest' },
      expiresAt: null,
      artifact: { artifactId: `art_${'b'.repeat(22)}`, kind: 'file', name: 'large.md' },
      revision: {
        revisionId: REVISION_ID,
        revisionNumber: 1,
        createdAt: '2026-08-19T00:00:00.000Z',
        kind: 'file',
        originalFileName: 'large.md',
        mediaType: 'text/markdown',
        byteCount: MAX_VIEWER_CACHED_BYTES + 1,
      },
      action: { type: 'content', path: `/api/v1/public/shares/${SHARE_ID}/content` },
    };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(resolution));
    vi.stubGlobal('fetch', fetch);
    await expect(
      loadViewerPayload(
        { accessType: 'protected', shareId: SHARE_ID },
        { accessType: 'protected', shareId: SHARE_ID, sessionId: SESSION_ID, token: TOKEN },
        undefined,
        undefined,
      ),
    ).resolves.toMatchObject({ kind: 'file', needsBytes: true });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('pages a public folder with the exact bounded cursor contract', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        Response.json(folderPage([{ path: 'docs', kind: 'directory' }], 'next-page')),
      )
      .mockResolvedValueOnce(
        Response.json(
          folderPage(
            [
              {
                path: 'docs/idea.md',
                kind: 'file',
                mediaType: 'text/markdown',
                contentHash: `sha256:${'b'.repeat(64)}`,
                byteCount: 12,
              },
            ],
            null,
          ),
        ),
      );
    vi.stubGlobal('fetch', fetch);

    await expect(
      loadViewerFolderEntries(folderResolution(), {
        accessType: 'protected',
        shareId: SHARE_ID,
        sessionId: SESSION_ID,
        token: TOKEN,
      }),
    ).resolves.toEqual([
      { path: 'docs', kind: 'directory' },
      expect.objectContaining({ path: 'docs/idea.md', kind: 'file' }),
    ]);
    expect(fetch.mock.calls[0]?.[0]).toBe(`/api/v1/public/shares/${SHARE_ID}/tree`);
    expect(fetch.mock.calls[1]?.[0]).toBe(
      `/api/v1/public/shares/${SHARE_ID}/tree?limit=100&cursor=next-page`,
    );
  });

  it.each([
    ['a repeated cursor', [folderPage([], 'again'), folderPage([], 'again')]],
    ['a revision mismatch', [{ ...folderPage([], null), revisionId: `rev_${'z'.repeat(22)}` }]],
  ])('rejects %s from the public folder boundary', async (_label, pages) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const page of pages) fetch.mockResolvedValueOnce(Response.json(page));
    vi.stubGlobal('fetch', fetch);

    await expect(
      loadViewerFolderEntries(folderResolution(), {
        accessType: 'protected',
        shareId: SHARE_ID,
        sessionId: SESSION_ID,
        token: TOKEN,
      }),
    ).rejects.toBeInstanceOf(PublicShareUnavailableError);
  });

  it('establishes Protected authority once with a capability and renews with only its token', async () => {
    const authority = {
      apiVersion: 'v1' as const,
      shareId: SHARE_ID,
      sessionId: SESSION_ID,
      token: TOKEN,
      issuedAt: '2026-08-19T00:00:00.000Z',
      expiresAt: '2026-08-20T00:00:00.000Z',
    };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(authority));
    vi.stubGlobal('fetch', fetch);

    await establishProtectedSession(SHARE_ID, SESSION_ID, { secret: SECRET });
    await establishProtectedSession(SHARE_ID, SESSION_ID, { token: TOKEN });

    expect(fetch.mock.calls.map((call) => JSON.parse(String(call[1]?.body)))).toEqual([
      { sessionId: SESSION_ID, secret: SECRET },
      { sessionId: SESSION_ID, token: TOKEN },
    ]);
    for (const call of fetch.mock.calls) {
      expect(call[0]).toBe(`/api/v1/public/shares/${SHARE_ID}/sessions`);
      expect(call[1]).toMatchObject({
        cache: 'no-store',
        credentials: 'include',
        referrerPolicy: 'no-referrer',
      });
      expect(String(call[0])).not.toContain(SECRET);
      expect(String(call[0])).not.toContain(TOKEN);
    }
  });

  it('uses discriminated Protected POST and Public secret-free GET authority', async () => {
    const protectedResolution = { ...folderResolution(), accessType: 'protected' as const };
    const publicResolution = {
      ...folderResolution(),
      accessType: 'public' as const,
      publicCode: PUBLIC_CODE,
      expiresAt: '2026-08-20T00:00:00.000Z',
      action: { type: 'tree' as const, path: `/api/v1/public/links/${PUBLIC_CODE}/tree` },
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(protectedResolution))
      .mockResolvedValueOnce(Response.json(publicResolution));
    vi.stubGlobal('fetch', fetch);

    await resolveViewerShare(
      { accessType: 'protected', shareId: SHARE_ID },
      { accessType: 'protected', shareId: SHARE_ID, sessionId: SESSION_ID, token: TOKEN },
    );
    await resolveViewerShare(
      { accessType: 'public', publicCode: PUBLIC_CODE },
      { accessType: 'public', publicCode: PUBLIC_CODE },
    );

    expect(fetch.mock.calls[0]).toEqual([
      `/api/v1/public/shares/${SHARE_ID}/resolve`,
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ token: TOKEN }) }),
    ]);
    expect(fetch.mock.calls[1]).toEqual([
      `/api/v1/public/links/${PUBLIC_CODE}/resolve`,
      expect.objectContaining({ method: 'GET', credentials: 'omit' }),
    ]);
  });

  it('scrubs and establishes an old fragment link, then replaces capability storage with token authority', async () => {
    const durable = memoryStorage();
    const tab = memoryStorage();
    durable.setItem(protectedSessionIdStorageKey(SHARE_ID), SESSION_ID);
    const replaceState = vi.fn();
    vi.stubGlobal('window', {
      location: { hash: `#${SECRET}`, pathname: `/s/${SHARE_ID}`, search: '' },
      history: { state: null, replaceState },
      localStorage: durable,
      sessionStorage: tab,
    });
    const resolution = {
      apiVersion: 'v1',
      shareId: SHARE_ID,
      accessType: 'protected',
      target: { mode: 'latest' },
      expiresAt: null,
      artifact: { artifactId: `art_${'b'.repeat(22)}`, kind: 'file', name: 'page.html' },
      revision: {
        revisionId: REVISION_ID,
        revisionNumber: 1,
        createdAt: '2026-08-19T00:00:00.000Z',
        kind: 'file',
        originalFileName: 'page.html',
        mediaType: 'text/html',
        byteCount: 10,
      },
      action: { type: 'content', path: `/api/v1/public/shares/${SHARE_ID}/content` },
    };
    const established = {
      apiVersion: 'v1',
      shareId: SHARE_ID,
      sessionId: SESSION_ID,
      token: TOKEN,
      issuedAt: '2026-08-19T00:00:00.000Z',
      expiresAt: '2026-08-20T00:00:00.000Z',
      resolution,
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(established))
      .mockResolvedValueOnce(Response.json({ apiVersion: 'v1', rendererOrigin: null }));
    vi.stubGlobal('fetch', fetch);

    await viewerLoader({
      params: { shareRef: SHARE_ID },
      request: new Request(`https://shelf.test/s/${SHARE_ID}`),
    } as never);

    expect(replaceState).toHaveBeenCalledWith(null, '', `/s/${SHARE_ID}`);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      sessionId: SESSION_ID,
      secret: SECRET,
    });
    expect(tab.getItem(capabilityStorageKey(SHARE_ID))).toBeNull();
    expect(durable.getItem(protectedViewerTokenStorageKey(SHARE_ID))).toBe(TOKEN);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `/api/v1/public/shares/${SHARE_ID}/sessions`,
      '/api/v1/public/config',
    ]);
  });

  it.each(['', '#short'])(
    'identifies an incomplete protected link (%s) without a lookup',
    async (hash) => {
      const durable = memoryStorage();
      durable.setItem(protectedSessionIdStorageKey(SHARE_ID), SESSION_ID);
      vi.stubGlobal('window', {
        location: { hash, pathname: `/s/${SHARE_ID}`, search: '' },
        history: { state: null, replaceState: vi.fn() },
        localStorage: durable,
        sessionStorage: memoryStorage(),
      });
      const fetch = vi.fn<typeof globalThis.fetch>();
      vi.stubGlobal('fetch', fetch);

      await expect(
        viewerLoader({
          params: { shareRef: SHARE_ID },
          request: new Request(`https://shelf.test/s/${SHARE_ID}`),
        } as never),
      ).rejects.toBeInstanceOf(IncompleteShareLinkError);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('renews the browser session in a new tab without replaying the capability', async () => {
    const durable = memoryStorage();
    const tab = memoryStorage();
    durable.setItem(protectedSessionIdStorageKey(SHARE_ID), SESSION_ID);
    durable.setItem(protectedViewerTokenStorageKey(SHARE_ID), TOKEN);
    vi.stubGlobal('window', {
      location: { hash: '', pathname: `/s/${SHARE_ID}`, search: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: durable,
      sessionStorage: tab,
    });
    const renewed = {
      apiVersion: 'v1',
      shareId: SHARE_ID,
      sessionId: SESSION_ID,
      token: `${TOKEN}r`,
      issuedAt: '2026-08-20T00:00:00.000Z',
      expiresAt: '2026-08-21T00:00:00.000Z',
    };
    const resolution = {
      apiVersion: 'v1',
      shareId: SHARE_ID,
      accessType: 'protected',
      target: { mode: 'latest' },
      expiresAt: null,
      artifact: { artifactId: `art_${'b'.repeat(22)}`, kind: 'file', name: 'page.html' },
      revision: {
        revisionId: REVISION_ID,
        revisionNumber: 1,
        createdAt: '2026-08-19T00:00:00.000Z',
        kind: 'file',
        originalFileName: 'page.html',
        mediaType: 'text/html',
        byteCount: 10,
      },
      action: { type: 'content', path: `/api/v1/public/shares/${SHARE_ID}/content` },
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(renewed))
      .mockResolvedValueOnce(Response.json(resolution))
      .mockResolvedValueOnce(Response.json({ apiVersion: 'v1', rendererOrigin: null }));
    vi.stubGlobal('fetch', fetch);

    await viewerLoader({
      params: { shareRef: SHARE_ID },
      request: new Request(`https://shelf.test/s/${SHARE_ID}`),
    } as never);

    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      sessionId: SESSION_ID,
      token: TOKEN,
    });
    expect(durable.getItem(protectedViewerTokenStorageKey(SHARE_ID))).toBe(`${TOKEN}r`);
  });

  it('replaces a rejected stored token with the link opened in this tab', async () => {
    const durable = memoryStorage();
    const tab = memoryStorage();
    durable.setItem(protectedSessionIdStorageKey(SHARE_ID), SESSION_ID);
    durable.setItem(protectedViewerTokenStorageKey(SHARE_ID), TOKEN);
    vi.stubGlobal('window', {
      location: { hash: `#${SECRET}`, pathname: `/s/${SHARE_ID}`, search: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: durable,
      sessionStorage: tab,
    });
    vi.stubGlobal('crypto', { randomUUID: () => NEW_SESSION_ID });
    const established = {
      apiVersion: 'v1',
      shareId: SHARE_ID,
      sessionId: NEW_SESSION_ID,
      token: `${TOKEN}n`,
      issuedAt: '2026-08-20T00:00:00.000Z',
      expiresAt: '2026-08-21T00:00:00.000Z',
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { retryable: false } }, { status: 404 }))
      .mockResolvedValueOnce(Response.json(established))
      .mockRejectedValue(new Error('stop after establishment'));
    vi.stubGlobal('fetch', fetch);

    await viewerLoader({
      params: { shareRef: SHARE_ID },
      request: new Request(`https://shelf.test/s/${SHARE_ID}`),
    } as never).catch(() => undefined);

    expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toEqual({
      sessionId: NEW_SESSION_ID,
      secret: SECRET,
    });
    expect(durable.getItem(protectedSessionIdStorageKey(SHARE_ID))).toBe(NEW_SESSION_ID);
    expect(durable.getItem(protectedViewerTokenStorageKey(SHARE_ID))).toBe(`${TOKEN}n`);
    expect(tab.getItem(capabilityStorageKey(SHARE_ID))).toBeNull();
  });

  it('retains a captured capability when initial establishment fails at the network boundary', async () => {
    const durable = memoryStorage();
    const tab = memoryStorage();
    durable.setItem(protectedSessionIdStorageKey(SHARE_ID), SESSION_ID);
    vi.stubGlobal('window', {
      location: { hash: `#${SECRET}`, pathname: `/s/${SHARE_ID}`, search: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: durable,
      sessionStorage: tab,
    });
    vi.stubGlobal(
      'fetch',
      // oxlint-disable-next-line unicorn/no-useless-promise-resolve-reject -- The async fetch mock adopts the rejected promise, which defers the offline failure compared with throwing directly.
      vi.fn<typeof globalThis.fetch>(async () => Promise.reject(new Error('offline'))),
    );

    await expect(
      viewerLoader({
        params: { shareRef: SHARE_ID },
        request: new Request(`https://shelf.test/s/${SHARE_ID}`),
      } as never),
    ).rejects.toMatchObject({ failure: 'transient' });
    expect(tab.getItem(capabilityStorageKey(SHARE_ID))).toBe(SECRET);
  });

  it.each([
    ['a 503 response', () => new Response('', { status: 503 })],
    [
      'an unreadable success body',
      () => {
        const response = Response.json({});
        vi.spyOn(response, 'json').mockRejectedValue(new Error('body interrupted'));
        return response;
      },
    ],
  ])('retains a captured capability after %s', async (_label, response) => {
    const durable = memoryStorage();
    const tab = memoryStorage();
    durable.setItem(protectedSessionIdStorageKey(SHARE_ID), SESSION_ID);
    vi.stubGlobal('window', {
      location: { hash: `#${SECRET}`, pathname: `/s/${SHARE_ID}`, search: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: durable,
      sessionStorage: tab,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async () => response()),
    );

    await expect(
      viewerLoader({
        params: { shareRef: SHARE_ID },
        request: new Request(`https://shelf.test/s/${SHARE_ID}`),
      } as never),
    ).rejects.toMatchObject({ failure: 'transient' });
    expect(tab.getItem(capabilityStorageKey(SHARE_ID))).toBe(SECRET);
  });

  it('removes a captured capability after a definitive establishment rejection', async () => {
    const durable = memoryStorage();
    const tab = memoryStorage();
    durable.setItem(protectedSessionIdStorageKey(SHARE_ID), SESSION_ID);
    vi.stubGlobal('window', {
      location: { hash: `#${SECRET}`, pathname: `/s/${SHARE_ID}`, search: '' },
      history: { state: null, replaceState: vi.fn() },
      localStorage: durable,
      sessionStorage: tab,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ error: { retryable: false } }, { status: 404 }),
      ),
    );

    await expect(
      viewerLoader({
        params: { shareRef: SHARE_ID },
        request: new Request(`https://shelf.test/s/${SHARE_ID}`),
      } as never),
    ).rejects.toMatchObject({ failure: 'terminal' });
    expect(tab.getItem(capabilityStorageKey(SHARE_ID))).toBeNull();
  });
});
