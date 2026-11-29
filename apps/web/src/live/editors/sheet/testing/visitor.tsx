import '@fontsource-variable/geist/wght.css';
import { createRoot } from 'react-dom/client';

import '../../../../styles.css';
import { LiveViewer } from '../../../live-viewer.js';

const root = document.querySelector('#root');
if (root === null) throw new Error('Fixture root is missing');

createRoot(root).render(
  <main className="viewer">
    <LiveViewer
      artifactId="art_0000000000000000000000"
      connection="connecting"
      liveType="sheet"
      permission="read-only"
      presence={[]}
      save={{ editedThrough: null, persistedThrough: null }}
      sync={{ kind: 'public', selector: location.pathname.split('/').at(-1) ?? '' }}
      title="Live sheets browser fixture"
    />
  </main>,
);
