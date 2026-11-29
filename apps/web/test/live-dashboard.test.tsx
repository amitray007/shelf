import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createLiveArtifact,
  loadLiveFeatureFlags,
  restoreLiveArtifact,
  setLiveEditMode,
} from '../src/dashboard/api.js';
import { ArtifactIcon } from '../src/dashboard/artifact-icon.js';
import { LiveEditModeControl } from '../src/dashboard/live-edit-mode.js';

const artifactId = `art_${'a'.repeat(22)}`;
const revisionId = `rev_${'b'.repeat(22)}`;

afterEach(() => vi.unstubAllGlobals());

describe('live dashboard', () => {
  it('reads flags and submits the selected artifact type and metadata', async () => {
    const input = {
      workspaceId: 'workspace-main',
      liveType: 'board',
      title: 'Sketches',
      description: 'Release workshop',
    } as const;
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ boardsEnabled: true }))
      .mockResolvedValueOnce(
        Response.json({
          apiVersion: 'v1',
          artifactId,
          workspaceId: input.workspaceId,
          kind: 'live',
          liveType: input.liveType,
          editMode: 'open',
          epoch: 0,
        }),
      );
    vi.stubGlobal('fetch', fetch);

    await expect(loadLiveFeatureFlags(new AbortController().signal)).resolves.toEqual({
      boardsEnabled: true,
      sheetsEnabled: false,
    });
    await expect(createLiveArtifact(input)).resolves.toMatchObject({ artifactId });
    expect(fetch).toHaveBeenLastCalledWith(
      '/api/v1/live/artifacts',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(input) }),
    );
  });

  it('renders distinct icons and reflects the loaded edit mode', () => {
    const board = renderToStaticMarkup(
      <ArtifactIcon kind="live" liveType="board" name="content.json" />,
    );
    const doc = renderToStaticMarkup(
      <ArtifactIcon kind="live" liveType="doc" name="content.json" />,
    );
    expect(board).toContain('aria-hidden="true"');
    expect(board).not.toBe(doc);

    const locked = renderToStaticMarkup(
      <LiveEditModeControl artifactId={artifactId} initialMode="locked" />,
    );
    expect(locked).toContain('role="switch"');
    expect(locked).toContain('aria-checked="true"');
    expect(locked).toContain('Lock browser editing');
  });

  it('sends explicit modes and the confirmation idempotency key', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ apiVersion: 'v1', artifactId, editMode: 'locked' }))
      .mockResolvedValueOnce(Response.json({ apiVersion: 'v1', artifactId }));
    vi.stubGlobal('fetch', fetch);

    await expect(setLiveEditMode(artifactId, 'locked')).resolves.toBe('locked');
    await restoreLiveArtifact(artifactId, revisionId, 'stable-confirmation-key');
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      `/api/v1/live/artifacts/${artifactId}/edit-mode`,
      expect.objectContaining({ method: 'POST', body: '{"editMode":"locked"}' }),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      `/api/v1/live/artifacts/${artifactId}/restore`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ revisionId, idempotencyKey: 'stable-confirmation-key' }),
      }),
    );
  });
});
