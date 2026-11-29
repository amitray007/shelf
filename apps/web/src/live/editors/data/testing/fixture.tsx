import { createRoot } from 'react-dom/client';

import '../../../../styles.css';
import { LiveViewer } from '../../../live-viewer.js';
import { PinnedDataDashboard } from '../editor.js';

const params = new URLSearchParams(location.search);
const artifactId = params.get('artifact') ?? '';
const selector = params.get('latest') ?? params.get('pinned');
const source =
  selector === null ? { kind: 'member' as const } : { kind: 'public' as const, selector };
const root = document.querySelector('#root');

if (root !== null) {
  createRoot(root).render(
    params.has('pinned') && source.kind === 'public' ? (
      <PinnedDataDashboard artifactId={artifactId} source={source} />
    ) : (
      <LiveViewer
        artifactId={artifactId}
        liveType="data"
        title="Revenue dashboard"
        sync={source}
        connection="connecting"
        permission={source.kind === 'member' ? 'edit' : 'read-only'}
        presence={[]}
        save={{ editedThrough: null, persistedThrough: null }}
      />
    ),
  );
}
