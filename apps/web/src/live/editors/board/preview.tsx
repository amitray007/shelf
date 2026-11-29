import { Select } from '@cloudflare/kumo/components/select';
import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite.js';
import { useMemo, useState } from 'react';
import { createTLSchema, Tldraw, type TLRecord, type TLStoreSnapshot } from 'tldraw';

import { boardAssetName } from './assets.js';
import 'tldraw/tldraw.css';
import './editor.css';

const assetUrls = getAssetUrlsByImport();
const exportSchema = createTLSchema().serialize();

export function SealedBoard({
  artifactId,
  records,
  schema = exportSchema,
  licenseKey,
  entryUrl,
}: {
  artifactId: string;
  records: readonly TLRecord[];
  schema?: TLStoreSnapshot['schema'];
  licenseKey: string;
  entryUrl: (path: string) => string;
}) {
  const [pageId, setPageId] = useState<string>();
  const snapshot = useMemo<TLStoreSnapshot>(
    () => ({ schema, store: Object.fromEntries(records.map((record) => [record.id, record])) }),
    [records, schema],
  );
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
        <section aria-label="Sealed whiteboard" className="live-sealed-whiteboard-canvas">
          <Tldraw
            assetUrls={assetUrls}
            assets={assets}
            colorScheme="dark"
            hideUi
            key={selected.id}
            licenseKey={licenseKey}
            onMount={(editor) => {
              editor.updateInstanceState({ isReadonly: true });
              editor.setCurrentPage(selected.id).zoomToFit();
              const bounds = editor.getContainer();
              const resize = new ResizeObserver(() => {
                editor.updateViewportScreenBounds(bounds).zoomToFit();
              });
              resize.observe(bounds);
              return () => resize.disconnect();
            }}
            snapshot={snapshot}
          />
        </section>
      ) : (
        <p>No shapes yet.</p>
      )}
    </div>
  );
}
