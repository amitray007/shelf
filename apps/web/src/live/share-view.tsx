import { useMemo } from 'react';

import { type PublicLivePayload, viewerSharePreviewUrl } from '../api.js';
import { LiveViewer } from './live-viewer.js';

export function LiveShareView({ payload }: { payload: PublicLivePayload }) {
  const { resolution, authority, liveType, sealed, snapshot } = payload;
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
      key={sealed ? resolution.revision.revisionId : resolution.shareId}
      artifactId={resolution.artifact.artifactId}
      liveType={liveType}
      title={resolution.revision.title ?? resolution.artifact.name}
      connection={sealed ? 'offline' : 'connecting'}
      permission="read-only"
      presence={[]}
      save={{ editedThrough: null, persistedThrough: null }}
      {...source}
      {...(snapshot === undefined ? {} : { snapshot })}
    />
  );
}
