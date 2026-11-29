import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite.js';
import type { RoomSnapshot } from '@tldraw/sync-core';
import { useEffect, useMemo, useState } from 'react';
import { TldrawImage, type TLRecord, type TLStoreSnapshot } from 'tldraw';

import { folderEntryDownloadUrl } from './api.js';
import { useSealedJson } from './sealed-json.js';
import 'tldraw/tldraw.css';

const assetUrls = getAssetUrlsByImport();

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
  const snapshot = useMemo<TLStoreSnapshot | undefined>(() => {
    if (!room?.schema) return undefined;
    const records = room.documents.map(({ state }) => state as TLRecord);
    return {
      schema: room.schema,
      store: Object.fromEntries(records.map((record) => [record.id, record])),
    };
  }, [room]);
  const assets = useMemo(
    () => ({
      async upload() {
        throw new Error('A sealed whiteboard cannot accept uploads.');
      },
      resolve(asset: Extract<TLRecord, { typeName: 'asset' }>) {
        const src = asset.props.src;
        const prefix = `/api/v1/live/${artifactId}/assets/`;
        if (typeof src !== 'string' || !src.startsWith(prefix)) return null;
        const name = src.slice(prefix.length);
        return /^[a-f0-9]{64}$/u.test(name)
          ? folderEntryDownloadUrl(revisionId, `assets/${name}`)
          : null;
      },
    }),
    [artifactId, revisionId],
  );

  if (room === undefined || licenseKey === undefined) return <output>Loading whiteboard…</output>;
  if (snapshot === undefined || licenseKey === null)
    return <output>The sealed preview is unavailable.</output>;
  if (!Object.values(snapshot.store).some(({ typeName }) => typeName === 'shape'))
    return <p>No shapes yet.</p>;
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- The SDK owns the generated image element.
    <div aria-label="Sealed whiteboard" className="live-sealed-whiteboard" role="img">
      <TldrawImage
        assetUrls={assetUrls}
        assets={assets}
        darkMode
        licenseKey={licenseKey}
        snapshot={snapshot}
      />
    </div>
  );
}
