import { ChalkboardIcon } from '@phosphor-icons/react/Chalkboard';
import { ChartBarIcon } from '@phosphor-icons/react/ChartBar';
import { FileTextIcon } from '@phosphor-icons/react/FileText';
import { PresentationIcon } from '@phosphor-icons/react/Presentation';
import { TableIcon } from '@phosphor-icons/react/Table';
import type { LiveType } from '@shelf/contracts';

export const liveArtifactTypes = [
  { value: 'doc', label: 'Document', icon: FileTextIcon },
  { value: 'slides', label: 'Slides', icon: PresentationIcon },
  { value: 'data', label: 'Dashboard', icon: ChartBarIcon },
  { value: 'board', label: 'Whiteboard', icon: ChalkboardIcon },
  { value: 'sheet', label: 'Sheet', icon: TableIcon },
] as const satisfies readonly { value: LiveType; label: string; icon: typeof FileTextIcon }[];

export function liveArtifactPath(workspaceId: string, artifactId: string): string {
  return `/app/w/${encodeURIComponent(workspaceId)}/artifacts/${encodeURIComponent(artifactId)}/live`;
}
