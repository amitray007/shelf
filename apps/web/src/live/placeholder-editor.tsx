import { Empty } from '@cloudflare/kumo/components/empty';
import { FileTextIcon } from '@phosphor-icons/react/FileText';
import { createRoot } from 'react-dom/client';

import type { LiveEditorModule, LiveEditorProps } from './editor-module.js';

export const editor: LiveEditorModule = {
  mount(container, props) {
    const stage = container.appendChild(document.createElement('div'));
    stage.className = 'live-placeholder';
    const root = createRoot(stage);
    const update = (next: LiveEditorProps) => {
      root.render(
        <Empty
          icon={<FileTextIcon aria-hidden="true" size={24} />}
          size="sm"
          title={next.permission === 'read-only' ? 'Preview unavailable' : 'Editor unavailable'}
        />,
      );
    };
    update(props);

    return {
      update,
      dispose() {
        stage.remove();
        // The parent React root may still be committing this host's removal.
        queueMicrotask(() => root.unmount());
      },
    };
  },
};
