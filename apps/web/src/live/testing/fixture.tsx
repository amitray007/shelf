import '@fontsource-variable/geist/wght.css';
import { createRoot } from 'react-dom/client';

import '../../styles.css';
import { LiveViewer } from '../live-viewer.js';

const root = document.querySelector('#root');
if (root === null) throw new Error('Fixture root is missing');

createRoot(root).render(
  <main className="viewer">
    <LiveViewer
      artifactId="fixture"
      connection="connected"
      liveType="doc"
      permission="read-only"
      presence={[
        { id: 'human', name: 'Nina Singh', kind: 'human' },
        {
          id: 'agent',
          name: 'Report agent',
          kind: 'agent',
          status: 'Updating the revenue table',
        },
      ]}
      save={{ editedThrough: null, persistedThrough: 12 }}
      title="November revenue and forecast"
    />
  </main>,
);
