import type { LiveType } from '@shelf/contracts';
import { FolderIcon } from '@phosphor-icons/react/Folder';

import { FileTypeIcon } from '../components/file-type-icon.js';
import { liveArtifactTypes } from './live-artifact-types.js';

export function ArtifactIcon({
  kind,
  liveType,
  name,
}: {
  readonly kind: 'file' | 'folder' | 'live';
  readonly name: string;
  readonly liveType?: LiveType | undefined;
}) {
  if (kind === 'live') {
    const Icon =
      liveArtifactTypes.find(({ value }) => value === liveType)?.icon ?? liveArtifactTypes[0].icon;
    return <Icon aria-hidden="true" size={20} />;
  }
  return kind === 'folder' ? (
    <FolderIcon aria-hidden="true" size={20} weight="regular" />
  ) : (
    <FileTypeIcon name={name} size={20} />
  );
}
