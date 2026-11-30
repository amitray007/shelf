import { Select } from '@cloudflare/kumo/components/select';
import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite.js';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createTLSchema, Tldraw, type TLRecord, type TLStoreSnapshot } from 'tldraw';

import { viewStateWriter } from '../../view-state.js';
import { readBoardView, watchBoardView, type BoardView } from './view.js';
import { boardAssetName } from './assets.js';
import 'tldraw/tldraw.css';
import './editor.css';

const assetUrls = getAssetUrlsByImport();
const exportSchema = createTLSchema().serialize();

export function SealedBoard({
  artifactId,
  viewKey,
  records,
  schema = exportSchema,
  licenseKey,
  entryUrl,
}: {
  artifactId: string;
  viewKey: string;
  records: readonly TLRecord[];
  schema?: TLStoreSnapshot['schema'];
  licenseKey: string;
  entryUrl: (path: string) => string;
}) {
  const saved = useMemo(() => readBoardView(viewKey), [viewKey]);
  const [pageId, setPageId] = useState(saved?.pageId);
  const writer = useRef<ReturnType<typeof viewStateWriter<BoardView>>>(null);
  useLayoutEffect(() => {
    const state = viewStateWriter<BoardView>(viewKey);
    writer.current = state;
    return () => {
      writer.current = null;
      state.dispose();
    };
  }, [viewKey]);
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
            onValueChange={(id) => {
              if (id === null || id === selected?.id) return;
              setPageId(id);
              writer.current?.save({ pageId: id });
            }}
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
              const view = saved?.pageId === selected.id ? saved : undefined;
              editor.updateInstanceState({ isReadonly: true, isGridMode: view?.grid ?? false });
              editor.setCurrentPage(selected.id);
              const bounds = editor.getContainer();
              const fit = () => editor.updateViewportScreenBounds(bounds).zoomToFit();
              const resize = new ResizeObserver(fit);
              if (view?.camera) {
                editor.setCamera(view.camera, { immediate: true });
              } else {
                fit();
                resize.observe(bounds);
              }
              // Keep the fit responsive for a fresh preview until the visitor moves the camera.
              let fitting = !view?.camera;
              const stopFit = () => {
                fitting = false;
                resize.disconnect();
              };
              bounds.addEventListener('pointerdown', stopFit);
              bounds.addEventListener('wheel', stopFit);
              bounds.addEventListener('keydown', stopFit);
              const unwatch = watchBoardView(editor, (state) => {
                if (!fitting) writer.current?.save(state);
              });
              return () => {
                bounds.removeEventListener('pointerdown', stopFit);
                bounds.removeEventListener('wheel', stopFit);
                bounds.removeEventListener('keydown', stopFit);
                resize.disconnect();
                unwatch();
              };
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
