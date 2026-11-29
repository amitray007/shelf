import type { HocuspocusProvider } from '@hocuspocus/provider';
import { liveDocExtensions, liveDocField } from '@shelf/core/live/doc';
import { Collaboration, isChangeOrigin } from '@tiptap/extension-collaboration';
import { CollaborationCaret } from '@tiptap/extension-collaboration-caret';
import { EditorContent, useEditor } from '@tiptap/react';
import {
  type CSSProperties,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';

import { editorTypography, readShelfDesignTokens } from '../../../design/tokens.js';
import { editor as placeholder } from '../../placeholder-editor.js';
import { connectLiveYjs } from '../../connection/yjs.js';
import type { LiveEditorModule, LiveEditorProps, LiveSyncState } from '../../editor-module.js';
import { renderLiveCaret } from './caret.js';
import { DocToolbar } from './toolbar.js';
import './editor.css';

function DocSurface({
  provider,
  editable,
  author,
}: {
  provider: HocuspocusProvider;
  editable: boolean;
  author: boolean;
}) {
  const [toolbarHeight, setToolbarHeight] = useState(0);
  const editor = useEditor({
    editable,
    injectCSS: false,
    editorProps: {
      attributes: {
        'aria-label': 'Document',
        class: 'doc-content',
        role: author ? 'textbox' : 'document',
        ...(author ? { 'aria-multiline': 'true', tabindex: '0' } : {}),
      },
    },
    extensions: [
      ...liveDocExtensions({
        updateDocument: author,
        filterTransaction: (transaction) => !isChangeOrigin(transaction),
      }),
      Collaboration.configure({ document: provider.document, field: liveDocField }),
      ...(author
        ? [
            CollaborationCaret.configure({
              provider,
              user: {},
              render: renderLiveCaret,
              selectionRender: (user) => ({
                class:
                  user.kind === 'agent' ? 'doc-selection doc-selection-agent' : 'doc-selection',
              }),
            }),
          ]
        : []),
    ],
  });
  useLayoutEffect(() => {
    if (!editor) return;
    const element = editor.view.dom;
    const focused = element.ownerDocument.activeElement === element;
    editor.setEditable(editable, false);
    if (author) element.setAttribute('aria-readonly', String(!editable));
    if (focused && element.ownerDocument.activeElement !== element) {
      element.focus({ preventScroll: true });
    }
  }, [author, editable, editor]);

  const typography = useMemo(() => editorTypography(readShelfDesignTokens()), []);
  return (
    <>
      {editable && editor && <DocToolbar editor={editor} measure={setToolbarHeight} />}
      {!editable && author && <div aria-hidden style={{ blockSize: toolbarHeight }} />}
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
  const [room, setRoom] = useState<{ provider: HocuspocusProvider; author: boolean }>();
  const [restored, setRestored] = useState(false);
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
      onDocument(provider, wasRestored, author) {
        setRoom({ provider, author });
        if (wasRestored) setRestored(true);
      },
      onState(next) {
        setState(next);
        notify(next);
      },
    });
  }, [artifactId, permission, selector, shareId, sourceKind]);

  if (!room) {
    return (
      <p className="doc-loading">
        {state?.connection === 'offline'
          ? 'Document unavailable while offline.'
          : 'Loading document…'}
      </p>
    );
  }
  return (
    <>
      {restored && (
        <output className="doc-restored">This document was restored to an earlier revision.</output>
      )}
      <DocSurface
        key={room.provider.document.clientID}
        provider={room.provider}
        author={room.author}
        editable={state?.connection === 'connected' && state.permission === 'edit'}
      />
    </>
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
        queueMicrotask(() => {
          root.unmount();
          stage.remove();
        });
      },
    };
  },
};
