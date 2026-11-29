import type { PublicLivePayload } from '../api.js';
import { LiveViewer } from './live-viewer.js';

export function LiveShareView({ payload }: { payload: PublicLivePayload }) {
  const { resolution, authority, liveType, snapshot } = payload;
  const sync =
    authority.accessType === 'protected'
      ? { kind: 'protected' as const, shareId: authority.shareId }
      : { kind: 'public' as const, selector: authority.publicCode };
  const accessKey = sync.kind === 'protected' ? sync.shareId : sync.selector;
  return (
    <LiveViewer
      key={snapshot === undefined ? `${sync.kind}:${accessKey}` : resolution.revision.revisionId}
      artifactId={resolution.artifact.artifactId}
      liveType={liveType}
      title={resolution.revision.title ?? resolution.artifact.name}
      connection={snapshot === undefined ? 'connecting' : 'offline'}
      permission="read-only"
      presence={[]}
      save={{ editedThrough: null, persistedThrough: null }}
      {...(snapshot === undefined ? { sync } : { snapshot })}
    />
  );
}
