import type { RoomSnapshot } from '@tldraw/sync-core';
import { useEffect, useState } from 'react';

import { SealedBoard } from '../live/editors/board/preview.js';
import { folderEntryDownloadUrl } from './api.js';
import { useSealedJson } from './sealed-json.js';

function useBoardLicense() {
  const [license, setLicense] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await fetch('/api/v1/public/config', {
        credentials: 'omit',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('Whiteboard configuration unavailable.');
      const { boardsEnabled, tldrawLicenseKey } = (await response.json()) as {
        boardsEnabled?: boolean;
        tldrawLicenseKey?: string;
      };
      if (!controller.signal.aborted) setLicense(boardsEnabled ? (tldrawLicenseKey ?? null) : null);
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setLicense(null);
    });
    return () => controller.abort();
  }, []);
  return license;
}

export default function LiveBoardPreview({
  artifactId,
  revisionId,
}: {
  artifactId: string;
  revisionId: string;
}) {
  const room = useSealedJson<RoomSnapshot>(revisionId, 'state.bin');
  const licenseKey = useBoardLicense();
  if (room === undefined || licenseKey === undefined) return <output>Loading whiteboard…</output>;
  if (room === null || licenseKey === null)
    return <output>The sealed preview is unavailable.</output>;
  return (
    <SealedBoard
      artifactId={artifactId}
      room={room}
      licenseKey={licenseKey}
      entryUrl={(path) => folderEntryDownloadUrl(revisionId, path)}
    />
  );
}
