import { useState } from 'react';
import type { LoaderFunctionArgs } from 'react-router';
import { useLoaderData, useParams } from 'react-router';

import { usePhone } from '../components/sheet/phone.js';
import { PhoneBackLink } from '../dashboard/phone-navigation.js';
import { isLiveType } from './editor-host.js';
import type { LiveType } from './editor-module.js';
import { LiveViewer } from './live-viewer.js';
import { useUnsavedEditsGuard } from './unsaved-edits-guard.js';

interface LiveArtifact {
  readonly artifactId: string;
  readonly liveType: LiveType;
  readonly title: string;
}

export async function liveArtifactLoader({
  params,
  request,
}: LoaderFunctionArgs): Promise<LiveArtifact> {
  const { artifactId, workspaceId } = params;
  if (artifactId === undefined || !/^art_[A-Za-z0-9_-]{22}$/u.test(artifactId)) {
    throw new Response('Artifact not found', { status: 404 });
  }
  const response = await fetch(`/api/v1/artifacts/${encodeURIComponent(artifactId)}`, {
    cache: 'no-store',
    credentials: 'same-origin',
    signal: request.signal,
  });
  if (!response.ok) throw response;

  const artifact: unknown = await response.json();
  if (
    typeof artifact !== 'object' ||
    artifact === null ||
    !('kind' in artifact) ||
    artifact.kind !== 'live' ||
    !('artifactId' in artifact) ||
    artifact.artifactId !== artifactId ||
    !('workspaceId' in artifact) ||
    artifact.workspaceId !== workspaceId ||
    !('liveType' in artifact) ||
    !isLiveType(artifact.liveType) ||
    (params.sheetEditor !== undefined &&
      (params.sheetEditor !== 'sheet' || artifact.liveType !== 'sheet')) ||
    !('name' in artifact) ||
    typeof artifact.name !== 'string'
  ) {
    throw new Response('Live artifact not found', { status: 404 });
  }

  return { artifactId, liveType: artifact.liveType, title: artifact.name };
}

const member = { kind: 'member' } as const;

export function LiveArtifactRoute() {
  const artifact = useLoaderData<typeof liveArtifactLoader>();
  const { workspaceId = '' } = useParams();
  const phone = usePhone();
  const [unsaved, setUnsaved] = useState(false);
  useUnsavedEditsGuard(unsaved);

  const editable =
    artifact.liveType === 'doc' ||
    artifact.liveType === 'board' ||
    artifact.liveType === 'data' ||
    artifact.liveType === 'slides' ||
    artifact.liveType === 'sheet';
  return (
    <LiveViewer
      {...artifact}
      back={
        phone ? (
          <PhoneBackLink
            label="artifact"
            to={`/app/w/${encodeURIComponent(workspaceId)}/artifacts/${encodeURIComponent(artifact.artifactId)}`}
          />
        ) : null
      }
      connection="offline"
      onSync={({ save, pendingInput }) =>
        setUnsaved(save.editedThrough !== null || pendingInput === true)
      }
      permission={editable ? 'edit' : 'read-only'}
      {...(editable ? { sync: member } : {})}
      presence={[]}
      save={{ editedThrough: null, persistedThrough: null }}
    />
  );
}
