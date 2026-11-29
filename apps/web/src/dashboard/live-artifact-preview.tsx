import { lazy, Suspense } from 'react';

import { liveEditors } from '../live/editor-host.js';
import type { LiveType } from '../live/editor-module.js';
import { folderEntryDownloadUrl } from './api.js';
import { useSealedJson } from './sealed-json.js';

const DataPreview = lazy(() =>
  import('../live/editors/data/editor.js').then(({ PinnedDataDashboard }) => ({
    default: PinnedDataDashboard,
  })),
);
const SlidesPreview = lazy(() => import('./live-slides-preview.js'));
const BoardPreview = lazy(() => import('./live-board-preview.js'));

function TextPreview({
  artifactId,
  liveType,
  revisionId,
}: {
  artifactId: string;
  liveType: 'doc' | 'slides';
  revisionId: string;
}) {
  const snapshot = useSealedJson<Readonly<Record<string, unknown>>>(revisionId, 'content.json');
  if (snapshot === undefined) return <output>Loading sealed preview…</output>;
  if (snapshot === null) return <output>The sealed preview is unavailable.</output>;
  const source = {
    kind: 'sealed' as const,
    entryUrl: (path: string) => folderEntryDownloadUrl(revisionId, path),
  };
  if (liveType === 'slides')
    return <SlidesPreview artifactId={artifactId} snapshot={snapshot} source={source} />;
  return (
    <liveEditors.doc
      artifactId={artifactId}
      connection="offline"
      liveType="doc"
      permission="read-only"
      presence={[]}
      snapshot={snapshot}
      sealedSource={source}
    />
  );
}

export function LiveArtifactPreview({
  artifactId,
  liveType,
  revisionId,
}: {
  artifactId: string;
  liveType: LiveType;
  revisionId: string;
}) {
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users need to scroll the preview.
    <section aria-label="Sealed revision preview" className="live-artifact-preview" tabIndex={0}>
      <Suspense fallback={<output>Loading sealed preview…</output>}>
        {liveType === 'data' ? (
          <DataPreview
            artifactId={artifactId}
            source={{
              kind: 'sealed',
              entryUrl: (path) => folderEntryDownloadUrl(revisionId, path),
            }}
          />
        ) : liveType === 'board' ? (
          <BoardPreview artifactId={artifactId} revisionId={revisionId} />
        ) : liveType === 'sheet' ? (
          <p>Open the live editor to view this sheet.</p>
        ) : (
          <TextPreview artifactId={artifactId} liveType={liveType} revisionId={revisionId} />
        )}
      </Suspense>
    </section>
  );
}
