import { lazy, Suspense } from 'react';

import { liveEditors } from '../live/editor-host.js';
import type { LiveType } from '../live/editor-module.js';
import { liveViewKey } from '../live/view-state.js';
import { folderEntryDownloadUrl } from './api.js';
import { useSealedJson } from './sealed-json.js';

const DataPreview = lazy(() =>
  import('../live/editors/data/editor.js').then(({ PinnedDataDashboard }) => ({
    default: PinnedDataDashboard,
  })),
);
const SlidesPreview = lazy(() => import('./live-slides-preview.js'));
const BoardPreview = lazy(() => import('./live-board-preview.js'));

function DocumentPreview({
  artifactId,
  liveType,
  revisionId,
}: {
  artifactId: string;
  liveType: 'doc' | 'slides' | 'sheet';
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
    return (
      <SlidesPreview
        artifactId={artifactId}
        revisionId={revisionId}
        snapshot={snapshot}
        source={source}
      />
    );
  const Editor = liveEditors[liveType];
  return (
    <Editor
      artifactId={artifactId}
      connection="offline"
      liveType={liveType}
      permission="read-only"
      presence={[]}
      snapshot={snapshot}
      sealedSource={source}
      viewContext={`sealed:${revisionId}`}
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
            viewKey={liveViewKey(artifactId, liveType, `sealed:${revisionId}`)}
            source={{
              kind: 'sealed',
              entryUrl: (path) => folderEntryDownloadUrl(revisionId, path),
            }}
          />
        ) : liveType === 'board' ? (
          <BoardPreview artifactId={artifactId} revisionId={revisionId} />
        ) : (
          <DocumentPreview
            key={revisionId}
            artifactId={artifactId}
            liveType={liveType}
            revisionId={revisionId}
          />
        )}
      </Suspense>
    </section>
  );
}
