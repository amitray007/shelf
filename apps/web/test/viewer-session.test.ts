import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { establishProtectedSession, loadViewerComments } from '../src/api.js';
import {
  dueViewerRenewal,
  onViewerSessionRefused,
  viewerSessionToken,
} from '../src/viewer-session.js';

const HOUR = 60 * 60 * 1000;
const sessionId = '00000000-0000-4000-8000-000000000000';

// The server clock is deliberately years away from the device clock.
function authority(shareId: string, token: string, lifetime = 24 * HOUR) {
  return {
    apiVersion: 'v1',
    shareId,
    sessionId,
    token,
    issuedAt: '2020-01-01T00:00:00.000Z',
    expiresAt: new Date(Date.parse('2020-01-01T00:00:00.000Z') + lifetime).toISOString(),
  };
}

const first = 'f'.repeat(40);
const second = 's'.repeat(40);

async function open(letter: string, lifetime?: number) {
  const shareId = `shr_${letter.repeat(22)}`;
  const fetch = vi.fn(async () => Response.json(authority(shareId, first, lifetime)));
  vi.stubGlobal('fetch', fetch);
  await establishProtectedSession(shareId, sessionId, { token: first });
  fetch.mockClear();
  return { shareId, fetch, held: { shareId, sessionId, token: first } };
}

describe('Protected viewer session renewal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { localStorage: { setItem: vi.fn() } });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('renews one hour before expiry and serves holders of the old token', async () => {
    const { shareId, fetch, held } = await open('a');
    fetch.mockImplementation(async () => Response.json(authority(shareId, second)));
    await vi.advanceTimersByTimeAsync(23 * HOUR - 1);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(viewerSessionToken(held)).toBe(second);
  });

  it('renews before a request when the timer is late', async () => {
    const { shareId, fetch, held } = await open('b');
    const sent: string[] = [];
    fetch.mockImplementation(async (...request: unknown[]) => {
      const [url, init] = request as [string, RequestInit];
      if (!url.includes(shareId)) return Response.json({}, { status: 503 });
      sent.push(`${url.split('/').at(-1)} ${String(init.body)}`);
      return Response.json(
        url.endsWith('/sessions') ? authority(shareId, second) : { items: [], nextCursor: null },
      );
    });
    vi.setSystemTime(Date.now() + 48 * HOUR);
    await loadViewerComments({
      resolution: {
        accessType: 'protected',
        shareId,
        action: { type: 'content', path: `/api/v1/public/shares/${shareId}/content` },
        revision: { revisionId: `rev_${'r'.repeat(22)}` },
      } as never,
      authority: { accessType: 'protected', ...held },
    }).catch(() => undefined);
    expect(sent.map((request) => request.split(' ')[0])).toEqual(['sessions', 'query']);
    expect(sent[1]).toContain(second);
  });

  it('does not hold requests while the old token still works', async () => {
    const { fetch } = await open('g');
    fetch.mockImplementation(() => Promise.withResolvers<Response>().promise);
    vi.setSystemTime(Date.now() + 23.5 * HOUR);
    expect(dueViewerRenewal()).toBeUndefined();
    vi.setSystemTime(Date.now() + HOUR);
    expect(dueViewerRenewal()).toBeInstanceOf(Promise);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('retries a network failure', async () => {
    const { shareId, fetch, held } = await open('c');
    const refused = vi.fn();
    onViewerSessionRefused(refused);
    fetch.mockRejectedValueOnce(new TypeError('offline'));
    fetch.mockImplementation(async () => Response.json(authority(shareId, second)));
    await vi.advanceTimersByTimeAsync(23 * HOUR + 60_000);
    expect(viewerSessionToken(held)).toBe(second);
    expect(refused).not.toHaveBeenCalled();
  });

  it('reports a refusal once and stops', async () => {
    const { fetch } = await open('d');
    const refused = vi.fn();
    onViewerSessionRefused(refused);
    fetch.mockImplementation(async () =>
      Response.json(
        { error: { code: 'SHARE_NOT_FOUND', message: 'gone', retryable: false } },
        { status: 404 },
      ),
    );
    await vi.advanceTimersByTimeAsync(48 * HOUR);
    expect(refused).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('leaves a share that ends within the hour alone', async () => {
    const { fetch } = await open('e', HOUR);
    await vi.advanceTimersByTimeAsync(48 * HOUR);
    expect(fetch).not.toHaveBeenCalled();
  });
});
