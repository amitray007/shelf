import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite.js';
import { useSync } from '@tldraw/sync';
import { createRoot } from 'react-dom/client';
import { atom, createUserId, type TLAssetStore, Tldraw, UserRecordType } from 'tldraw';
import 'tldraw/tldraw.css';

const params = new URLSearchParams(window.location.search);
const boardId = params.get('board') ?? 'demo';
const name = params.get('name') ?? 'Visitor';

const users = {
  currentUser: atom(
    'board user',
    UserRecordType.create({
      id: createUserId(crypto.randomUUID()),
      name,
      color: '#2266cc',
    }),
  ),
};

const assetUrls = getAssetUrlsByImport();
const assets: TLAssetStore = {
  async upload(_asset, file, signal) {
    const response = await fetch('/uploads', { method: 'PUT', body: file, signal });
    if (!response.ok) throw new Error(`Image upload failed (${response.status})`);
    return response.json();
  },
  resolve: (asset) => asset.props.src,
};

function Board() {
  const store = useSync({
    uri: new URL(`/connect/${encodeURIComponent(boardId)}`, window.location.origin).href,
    users,
    assets,
  });

  return (
    <main style={{ position: 'fixed', inset: 0 }}>
      <Tldraw
        store={store}
        assetUrls={assetUrls}
        licenseKey={import.meta.env.VITE_TLDRAW_LICENSE_KEY || undefined}
      />
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing root element');
createRoot(root).render(<Board />);
