import { Select } from '@cloudflare/kumo/components/select';
import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite.js';
import type { RoomSnapshot } from '@tldraw/sync-core';
import { useMemo, useState } from 'react';
import { TldrawImage, type TLRecord, type TLStoreSnapshot } from 'tldraw';

import { boardAssetName } from './assets.js';
import 'tldraw/tldraw.css';
import './editor.css';

const assetUrls = getAssetUrlsByImport();

export function SealedBoard({
  artifactId,
  room,
  licenseKey,
  entryUrl,
}: {
  artifactId: string;
  room: RoomSnapshot;
  licenseKey: string;
  entryUrl: (path: string) => string;
}) {
  const [pageId, setPageId] = useState<string>();
  const snapshot = useMemo<TLStoreSnapshot | undefined>(() => {
    if (!room.schema || !Array.isArray(room.documents)) return undefined;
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
        const name = boardAssetName(artifactId, asset.props.src);
        return name === undefined ? null : entryUrl(`assets/${name}`);
      },
    }),
    [artifactId, entryUrl],
  );

  if (snapshot === undefined) return <output>The sealed preview is unavailable.</output>;
  const records = Object.values(snapshot.store);
  const pages = records
    .filter((record) => record.typeName === 'page')
    .sort((a, b) => (a.index < b.index ? -1 : Number(a.index > b.index)));
  const selected = pages.find((page) => page.id === pageId) ?? pages[0];
  const hasShapes = records.some(
    (record) => record.typeName === 'shape' && record.parentId === selected?.id,
  );

  return (
    <div className="live-sealed-whiteboard">
      {pages.length > 1 && (
        <div className="live-sealed-whiteboard-pages">
          <Select<string>
            aria-label="Whiteboard page"
            onValueChange={(id) => setPageId(id ?? undefined)}
            size="sm"
            value={selected?.id ?? null}
          >
            {pages.map(({ id, name }) => (
              <Select.Option key={id} value={id}>
                {name}
              </Select.Option>
            ))}
          </Select>
        </div>
      )}
      {selected && hasShapes ? (
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- The SDK owns the generated image element.
        <div aria-label="Sealed whiteboard" className="live-sealed-whiteboard-image" role="img">
          <TldrawImage
            assetUrls={assetUrls}
            assets={assets}
            darkMode
            key={selected.id}
            licenseKey={licenseKey}
            pageId={selected.id}
            snapshot={snapshot}
          />
        </div>
      ) : (
        <p>No shapes yet.</p>
      )}
    </div>
  );
}
