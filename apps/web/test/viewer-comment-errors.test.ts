import { afterEach, expect, it, vi } from 'vitest';

import { loadViewerComments, type ViewerCommentContext } from '../src/api.js';

const publicCode = 'AbCdEf0123_-';
const context = {
  authority: { accessType: 'public', publicCode },
  resolution: {
    accessType: 'public',
    publicCode,
    target: { mode: 'latest' },
    revision: { revisionId: `rev_${'c'.repeat(22)}` },
    action: { type: 'content', path: `/api/v1/public/links/${publicCode}/content` },
  },
} as unknown as ViewerCommentContext;

afterEach(() => vi.unstubAllGlobals());

it.each([
  [400, 'INVALID_REQUEST', 'Comments are disabled for this share.'],
  [404, 'SHARE_NOT_FOUND', 'This shared link or comment is unavailable.'],
])('explains a comment refused with %s %s', async (status, code, expected) => {
  const message = code === 'SHARE_NOT_FOUND' ? 'The requested share was not found.' : expected;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ error: { code, message, retryable: false } }, { status })),
  );
  await expect(loadViewerComments(context)).rejects.toThrow(expected);
});

it('does not call the file unavailable when a comment request gets no answer', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('offline');
    }),
  );
  await expect(loadViewerComments(context)).rejects.toThrow(
    'Could not reach the discussion. Try again.',
  );
});
