import type { PublicLivePayload } from '../api.js';
import { LiveViewer } from './live-viewer.js';

export function LiveShareView({ payload }: { payload: PublicLivePayload }) {
  const { resolution, authority, liveType, snapshot } = payload;
  const sync =
    authority.accessType === 'protected'
      ? { kind: 'protected' as const, shareId: authority.shareId }
      : { kind: 'public' as const, selector: authority.publicCode };
  const pinnedData =
    (liveType === 'data' || liveType === 'slides') && resolution.target.mode === 'pinned';
  const sealed = pinnedData || snapshot !== undefined;
  const accessKey = sync.kind === 'protected' ? sync.shareId : sync.selector;
  return (
    <LiveViewer
      key={sealed ? resolution.revision.revisionId : `${sync.kind}:${accessKey}`}
      artifactId={resolution.artifact.artifactId}
      liveType={liveType}
      title={resolution.revision.title ?? resolution.artifact.name}
      connection={sealed ? 'offline' : 'connecting'}
      permission="read-only"
      presence={[]}
      save={{ editedThrough: null, persistedThrough: null }}
      {...(pinnedData
        ? { pinnedDataSource: sync }
        : snapshot === undefined
          ? { sync }
          : { snapshot })}
    />
  );
}
