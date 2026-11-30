import { createRoot } from 'react-dom/client';

import '../../../../styles.css';
import { LiveViewer } from '../../../live-viewer.js';

const root = document.querySelector('#root');
if (root === null) throw new Error('Fixture root is missing');
const selector = new URLSearchParams(location.search).get('share');

createRoot(root).render(
  <LiveViewer
    artifactId="art_0123456789abcdefghijkl"
    connection="connecting"
    liveType="board"
    permission={selector === null ? 'edit' : 'read-only'}
    presence={[]}
    save={{ editedThrough: null, persistedThrough: null }}
    sync={selector === null ? { kind: 'member' } : { kind: 'public', selector }}
    title="Live board browser fixture"
  />,
);
