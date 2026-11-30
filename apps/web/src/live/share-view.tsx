import { useMemo } from 'react';

import { type PublicLivePayload, viewerSharePreviewUrl } from '../api.js';
import { LiveViewer } from './live-viewer.js';

export function LiveShareView({ payload }: { payload: PublicLivePayload }) {
  const { resolution, authority, liveType, sealed, snapshot } = payload;
  const selector = authority.accessType === 'protected' ? authority.shareId : authority.publicCode;
  const view = sealed ? (`sealed:${resolution.revision.revisionId}` as const) : 'working';
  const exportPath =
    authority.accessType === 'protected'
      ? `/api/v1/public/shares/${encodeURIComponent(authority.shareId)}`
      : `/api/v1/public/links/${encodeURIComponent(authority.publicCode)}`;
  const exportQuery = sealed
    ? `?revisionId=${encodeURIComponent(resolution.revision.revisionId)}`
    : '';
  const source = useMemo(
    () =>
      sealed
        ? {
            sealedSource: {
              kind: 'sealed' as const,
              entryUrl: (path: string) => viewerSharePreviewUrl(resolution, authority, path),
            },
          }
        : {
            sync:
              authority.accessType === 'protected'
                ? { kind: 'protected' as const, shareId: authority.shareId }
                : { kind: 'public' as const, selector: authority.publicCode },
          },
    [authority, resolution, sealed],
  );
  return (
    <LiveViewer
      key={`${selector}:${view}`}
      viewContext={`share:${authority.accessType}:${selector}:${view}`}
      artifactId={resolution.artifact.artifactId}
      liveType={liveType}
      title={resolution.revision.title ?? resolution.artifact.name}
      connection={sealed ? 'offline' : 'connecting'}
      permission="read-only"
      presence={[]}
      save={{ editedThrough: null, persistedThrough: null }}
      {...source}
      {...(liveType === 'slides'
        ? { shareExportUrl: `${exportPath}/live/export${exportQuery}` }
        : {})}
      {...(snapshot === undefined ? {} : { snapshot })}
    />
  );
}
