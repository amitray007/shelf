import type { HocuspocusProvider } from '@hocuspocus/provider';
import { liveDocExtensions, liveDocField } from '@shelf/core/live/doc';
import { Collaboration, isChangeOrigin } from '@tiptap/extension-collaboration';
import { CollaborationCaret } from '@tiptap/extension-collaboration-caret';
import { EditorContent, useEditor } from '@tiptap/react';
import { type CSSProperties, useEffect, useEffectEvent, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { editorTypography, readShelfDesignTokens } from '../../../design/tokens.js';
import { editor as placeholder } from '../../placeholder-editor.js';
import { connectLiveYjs } from '../../connection/yjs.js';
import type { LiveEditorModule, LiveEditorProps, LiveSyncState } from '../../editor-module.js';
import { renderLiveCaret } from './caret.js';
import { DocToolbar } from './toolbar.js';
import './editor.css';

function DocSurface({ provider, editable }: { provider: HocuspocusProvider; editable: boolean }) {
  const editor = useEditor({
    editable,
    injectCSS: false,
    editorProps: {
      attributes: {
        'aria-label': 'Document',
        class: 'doc-content',
        role: editable ? 'textbox' : 'document',
        ...(editable ? { 'aria-multiline': 'true' } : {}),
      },
    },
    extensions: [
      ...liveDocExtensions({
        updateDocument: editable,
        filterTransaction: (transaction) => !isChangeOrigin(transaction),
      }),
      Collaboration.configure({ document: provider.document, field: liveDocField }),
      CollaborationCaret.configure({
        provider,
        user: {},
        render: renderLiveCaret,
        selectionRender: (user) => ({
          class: user.kind === 'agent' ? 'doc-selection doc-selection-agent' : 'doc-selection',
        }),
      }),
    ],
  });
  const typography = useMemo(() => editorTypography(readShelfDesignTokens()), []);
  return (
    <>
      {editable && editor && <DocToolbar editor={editor} />}
      <EditorContent
        editor={editor}
        className="doc-body"
        style={
          {
            '--doc-font': typography.fontFamily,
            '--doc-font-size': `${typography.body.fontSize}px`,
          } as CSSProperties
        }
      />
    </>
  );
}

function ConnectedDoc({ artifactId, permission, sync, onSync }: LiveEditorProps) {
  const [provider, setProvider] = useState<HocuspocusProvider | null>(null);
  const [state, setState] = useState<LiveSyncState>();
  const notify = useEffectEvent((next: LiveSyncState) => onSync?.(next));
  const sourceKind = sync?.kind;
  const selector = sync?.kind === 'public' ? sync.selector : undefined;
  const shareId = sync?.kind === 'protected' ? sync.shareId : undefined;

  useEffect(() => {
    const source =
      sourceKind === 'member'
        ? ({ kind: 'member' } as const)
        : selector !== undefined
          ? ({ kind: 'public', selector } as const)
          : shareId !== undefined
            ? ({ kind: 'protected', shareId } as const)
            : undefined;
    if (source === undefined) return;
    return connectLiveYjs({
      artifactId,
      source,
      edit: permission === 'edit',
      onDocument: setProvider,
      onState(next) {
        setState(next);
        notify(next);
      },
    });
  }, [artifactId, permission, selector, shareId, sourceKind]);

  if (!provider || state?.connection !== 'connected') {
    return (
      <p className="doc-loading">
        {state?.connection === 'offline'
          ? 'Document unavailable while offline.'
          : 'Loading document…'}
      </p>
    );
  }
  return (
    <DocSurface
      key={provider.document.clientID}
      provider={provider}
      editable={state.permission === 'edit'}
    />
  );
}

function SealedDoc({ snapshot }: Required<Pick<LiveEditorProps, 'snapshot'>>) {
  const editor = useEditor(
    {
      content: snapshot,
      editable: false,
      injectCSS: false,
      editorProps: {
        attributes: { class: 'doc-content', role: 'document', 'aria-label': 'Document' },
      },
      extensions: liveDocExtensions({ updateDocument: false }),
    },
    [snapshot],
  );
  return <EditorContent editor={editor} className="doc-body" />;
}

export const editor: LiveEditorModule = {
  mount(container, props) {
    if (props.sync === undefined && props.snapshot === undefined)
      return placeholder.mount(container, props);
    const stage = container.appendChild(document.createElement('div'));
    stage.className = 'doc-editor';
    const root = createRoot(stage);
    const update = (next: LiveEditorProps) =>
      root.render(
        next.snapshot === undefined ? (
          <ConnectedDoc {...next} />
        ) : (
          <SealedDoc snapshot={next.snapshot} />
        ),
      );
    update(props);
    return {
      update,
      dispose() {
        stage.remove();
        queueMicrotask(() => root.unmount());
      },
    };
  },
};
