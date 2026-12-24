import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  isSlideLayout,
  type JSONContent,
  liveSlidesSchema,
  liveSlidesExtensions,
  liveSlidesField,
  slideChartSlots,
  type SlideLayout,
} from '@shelf/core/live/slides';
import { type Editor, Extension } from '@tiptap/core';
import { Collaboration, isChangeOrigin } from '@tiptap/extension-collaboration';
import { CollaborationCaret } from '@tiptap/extension-collaboration-caret';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, Selection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { EditorContent, useEditor, useEditorState } from '@tiptap/react';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { connectLiveYjs } from '../../connection/yjs.js';
import type { LiveEditorModule, LiveEditorProps, LiveSyncState } from '../../editor-module.js';
import { editorViewKey } from '../../view-state.js';
import { editor as placeholder } from '../../placeholder-editor.js';
import { renderLiveCaret } from '../doc/caret.js';
import '../doc/editor.css';
import { Button } from '@cloudflare/kumo/components/button';
import { CaretLeftIcon } from '@phosphor-icons/react/CaretLeft';
import { CaretRightIcon } from '@phosphor-icons/react/CaretRight';
import { XIcon } from '@phosphor-icons/react/X';
import { Modal } from '../../../dashboard/dialogs.js';
import { ActiveChartSlide, SlideChartExtension, SlideSlots, useSlideSlots } from './chart.js';
import { type DataSlotSource, useSealedSlotSource } from '../data/slot-data.js';
import { liveImageExtension } from '../doc/images.js';
import { downloadDeck, downloadSlideExport, SlideFrame, SlidePreview } from './preview.js';
import { DeckToolbar } from './toolbar.js';
import { swipeStep, useSlideView } from './view.js';
import './editor.css';

interface Slide {
  id: string;
  layout: SlideLayout;
  node: ProseMirrorNode;
  position: number;
}

function readSlides(doc: ProseMirrorNode): Slide[] {
  const slides: Slide[] = [];
  let position = 0;
  for (const node of doc.children) {
    const { slideId, layout } = node.attrs;
    if (typeof slideId === 'string' && isSlideLayout(layout))
      slides.push({ id: slideId, layout, node, position });
    position += node.nodeSize;
  }
  return slides;
}

const deckCommand = new PluginKey('deckCommand');
const activeSlide = new PluginKey<string | undefined>('activeSlide');

const protectOtherSlides = Extension.create({
  name: 'protectOtherSlides',
  addProseMirrorPlugins() {
    return [
      new Plugin<string | undefined>({
        key: activeSlide,
        state: {
          init: () => undefined,
          apply: (transaction, previous) => {
            const selected = transaction.getMeta(activeSlide) as
              | { id: string | undefined }
              | undefined;
            return selected === undefined ? previous : selected.id;
          },
        },
        props: {
          decorations(state) {
            const slides = readSlides(state.doc);
            const selected = activeSlide.getState(state) ?? slides[0]?.id;
            return DecorationSet.create(
              state.doc,
              slides
                .filter((slide) => slide.id !== selected)
                .map((slide) =>
                  Decoration.node(slide.position, slide.position + slide.node.nodeSize, {
                    hidden: 'hidden',
                  }),
                ),
            );
          },
        },
        filterTransaction(transaction, state) {
          if (
            !transaction.docChanged ||
            isChangeOrigin(transaction) ||
            transaction.getMeta(deckCommand)
          )
            return true;
          const before = state.doc.children;
          if (before.length !== transaction.doc.childCount) return false;
          return before.every((slide, index) => {
            const next = transaction.doc.child(index);
            return (
              slide.attrs.slideId === next.attrs.slideId &&
              (slide.attrs.slideId === activeSlide.getState(state) || slide.eq(next))
            );
          });
        },
      }),
    ];
  },
});

function addSlide(editor: Editor, select: (id: string) => void) {
  const id = crypto.randomUUID();
  const type = editor.schema.nodes.slide;
  if (!type) return;
  const node = type.createAndFill({ slideId: id, layout: 'title-and-body' });
  if (!node) return;
  editor.view.dispatch(
    editor.state.tr.insert(editor.state.doc.content.size, node).setMeta(deckCommand, true),
  );
  select(id);
}

function moveSlide(editor: Editor, id: string, destination: string) {
  const slides = readSlides(editor.state.doc);
  const from = slides.findIndex((slide) => slide.id === id);
  const to = slides.findIndex((slide) => slide.id === destination);
  const slide = slides[from];
  const target = slides[to];
  if (!slide || !target || from === to) return;
  const tr = editor.state.tr.delete(slide.position, slide.position + slide.node.nodeSize);
  const insertion = target.position + (from < to ? target.node.nodeSize : 0);
  tr.insert(tr.mapping.map(insertion), slide.node);
  editor.view.dispatch(tr.setMeta(deckCommand, true));
}

function SlideList({
  editor,
  slides,
  selected,
  editable,
  select,
}: {
  editor: Editor;
  slides: Slide[];
  selected: string | undefined;
  editable: boolean;
  select(id: string): void;
}) {
  const dragging = useRef<string | undefined>(undefined);
  return (
    <ol aria-label="Slides" className="slides-list">
      {slides.map((slide, index) => (
        <li key={slide.id}>
          <button
            type="button"
            aria-current={slide.id === selected ? 'true' : undefined}
            aria-label={`Slide ${index + 1}: ${slide.node.firstChild?.textContent || 'Untitled'}`}
            aria-keyshortcuts={editable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
            draggable={editable}
            onClick={() => select(slide.id)}
            onKeyDown={(event) => {
              const direction = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
              if (!direction || !editable || !event.altKey) return;
              event.preventDefault();
              const target = slides[index + direction];
              if (target) moveSlide(editor, slide.id, target.id);
              event.currentTarget.focus();
            }}
            onDragStart={(event) => {
              dragging.current = slide.id;
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', slide.id);
            }}
            onDragEnd={() => {
              dragging.current = undefined;
            }}
            onDragOver={(event) => {
              if (editable && dragging.current) event.preventDefault();
            }}
            onDrop={(event) => {
              if (!editable || !dragging.current) return;
              event.preventDefault();
              moveSlide(editor, dragging.current, slide.id);
              dragging.current = undefined;
            }}
          >
            <span className="slides-number">{index + 1}</span>
          </button>
          <div className="slides-thumbnail" inert aria-hidden="true">
            <SlideFrame>
              <SlidePreview node={slide.node} />
            </SlideFrame>
          </div>
        </li>
      ))}
    </ol>
  );
}

function Deck({
  editor,
  editable,
  author,
  source,
  artifactId,
  viewKey,
  shareExportUrl,
  provider = null,
}: {
  source: DataSlotSource | undefined;
  artifactId: string;
  viewKey: string;
  shareExportUrl?: string | undefined;
  provider?: HocuspocusProvider | null;
  editor: Editor;
  editable: boolean;
  author: boolean;
}) {
  const doc = useEditorState({
    editor,
    selector: ({ editor: current }) => current.state.doc,
    equalityFn: Object.is,
  });
  const slides = readSlides(doc);
  const slots = useSlideSlots(
    source,
    artifactId,
    slideChartSlots(doc.toJSON().content ?? []),
    provider,
  );
  const { selected, select: setSelection } = useSlideView(viewKey, slides);
  const [presenting, setPresenting] = useState(false);
  const [exportError, setExportError] = useState(false);
  const pane = useRef<HTMLDialogElement>(null);
  const swipe = useRef<{ x: number; y: number }>(null);
  const present = useRef<HTMLButtonElement>(null);
  const [deleteId, setDeleteId] = useState<string>();
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const selectedId = selected?.id;

  useLayoutEffect(() => {
    editor.setEditable(editable && !presenting, false);
    if (author) editor.view.dom.setAttribute('aria-readonly', String(!editable || presenting));
  }, [author, editable, editor, presenting]);

  useLayoutEffect(() => {
    const transaction = editor.state.tr.setMeta(activeSlide, { id: selectedId });
    const slide = readSlides(editor.state.doc).find((item) => item.id === selectedId);
    if (slide && editor.isEditable)
      transaction.setSelection(Selection.near(editor.state.doc.resolve(slide.position + 1)));
    editor.view.dispatch(transaction);
  }, [editor, selectedId]);

  function startPresentation() {
    const dialog = pane.current;
    if (!dialog || !selected) return;
    setPresenting(true);
    dialog.showModal();
  }

  function stopPresentation() {
    setPresenting(false);
    present.current?.focus();
  }

  function advance(direction: number) {
    const index = slides.findIndex((slide) => slide.id === selectedId);
    const next = slides[index + direction];
    if (next) setSelection(next.id);
  }

  function exportDeck(download: () => Promise<void>) {
    setExportError(false);
    void download().catch(() => setExportError(true));
  }

  const deleteTarget = slides.find((slide) => slide.id === deleteId);
  function confirmDelete() {
    const target = readSlides(editor.state.doc).find((slide) => slide.id === deleteId);
    if (target && editor.isEditable)
      editor.view.dispatch(
        editor.state.tr
          .delete(target.position, target.position + target.node.nodeSize)
          .setMeta(deckCommand, true),
      );
    setDeleteId(undefined);
  }

  return (
    <SlideSlots.Provider value={slots}>
      <div className="slides-deck">
        <DeckToolbar
          editor={editor}
          editable={editable}
          layout={selected?.layout}
          add={() => addSlide(editor, setSelection)}
          remove={() => setDeleteId(selectedId)}
          changeLayout={(layout) => {
            const current = readSlides(editor.state.doc).find((slide) => slide.id === selectedId);
            if (current && editor.isEditable)
              editor.view.dispatch(
                editor.state.tr.setNodeAttribute(current.position, 'layout', layout),
              );
          }}
          present={startPresentation}
          presentButton={present}
          exportHtml={() =>
            exportDeck(() =>
              source?.kind === 'member' || shareExportUrl !== undefined
                ? downloadSlideExport(artifactId, 'html', shareExportUrl)
                : downloadDeck(slides.map(({ node }) => node)),
            )
          }
          exportPptx={
            source?.kind === 'member'
              ? () => exportDeck(() => downloadSlideExport(artifactId, 'pptx'))
              : undefined
          }
        />
        {exportError && (
          <output className="slides-export-error">Could not export this deck.</output>
        )}
        <div className="slides-workspace">
          <SlideList
            editor={editor}
            slides={slides}
            selected={selectedId}
            editable={editable}
            select={setSelection}
          />
          <div className="slides-stage">
            {!selected && <p className="slides-empty">No slides yet.</p>}
            <div className="slides-canvas" hidden={!selected}>
              <SlideFrame>
                <ActiveChartSlide.Provider value={selectedId}>
                  <EditorContent editor={editor} />
                </ActiveChartSlide.Provider>
              </SlideFrame>
            </div>
          </div>
        </div>
        <Modal
          title="Delete slide?"
          description={
            deleteTarget
              ? `Remove slide ${slides.indexOf(deleteTarget) + 1} from this deck.`
              : 'Remove this slide from the deck.'
          }
          open={editable && deleteTarget !== undefined}
          onOpenChange={(open) => {
            if (!open) setDeleteId(undefined);
          }}
          initialFocus={cancelDelete}
          size="sm"
        >
          <div className="dialog-actions">
            <Button onClick={() => setDeleteId(undefined)} ref={cancelDelete}>
              Cancel
            </Button>
            <Button onClick={confirmDelete} variant="destructive">
              Delete slide
            </Button>
          </div>
        </Modal>
        <dialog
          className="slides-presentation"
          aria-label="Present slides"
          ref={pane}
          onClose={stopPresentation}
          onPointerDown={(event) => {
            // A second finger means a pinch, and a zoomed page uses drags to pan.
            swipe.current =
              event.pointerType === 'touch' &&
              event.isPrimary &&
              (window.visualViewport?.scale ?? 1) <= 1.01
                ? { x: event.clientX, y: event.clientY }
                : null;
          }}
          onPointerCancel={() => {
            swipe.current = null;
          }}
          onPointerUp={(event) => {
            const start = swipe.current;
            swipe.current = null;
            if (!start || !event.isPrimary) return;
            const step = swipeStep(event.clientX - start.x, event.clientY - start.y);
            if (step) advance(step);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
            event.preventDefault();
            advance(event.key === 'ArrowLeft' ? -1 : 1);
          }}
        >
          {presenting && selected && (
            <SlideFrame>
              <SlidePreview node={selected.node} />
            </SlideFrame>
          )}
          <div className="slides-present-controls">
            <Button
              aria-label="Previous slide"
              icon={CaretLeftIcon}
              shape="square"
              variant="ghost"
              onClick={() => advance(-1)}
              aria-disabled={selected === slides[0]}
            />
            <output aria-label="Slide number">
              {slides.findIndex((slide) => slide.id === selectedId) + 1} / {slides.length}
            </output>
            <Button
              aria-label="Next slide"
              icon={CaretRightIcon}
              shape="square"
              variant="ghost"
              onClick={() => advance(1)}
              aria-disabled={selected === slides.at(-1)}
            />
            <Button
              aria-label="Exit presentation"
              icon={XIcon}
              shape="square"
              variant="ghost"
              onClick={() => pane.current?.close()}
            />
          </div>
        </dialog>
      </div>
    </SlideSlots.Provider>
  );
}

function DeckEditor({
  provider,
  artifactId,
  viewKey,
  source,
  author,
  editable,
  shareExportUrl,
}: {
  provider: HocuspocusProvider;
  artifactId: string;
  viewKey: string;
  source: LiveEditorProps['sync'];
  author: boolean;
  editable: boolean;
  shareExportUrl: string | undefined;
}) {
  const editor = useEditor({
    editable,
    immediatelyRender: false,
    injectCSS: false,
    editorProps: {
      attributes: {
        'aria-label': 'Slide canvas',
        class: 'doc-content slides-content',
        role: author ? 'textbox' : 'document',
        ...(author ? { 'aria-multiline': 'true' } : {}),
      },
    },
    extensions: [
      protectOtherSlides,
      ...liveSlidesExtensions(
        {
          updateDocument: author,
          filterTransaction: (transaction) => !isChangeOrigin(transaction),
        },
        SlideChartExtension,
        liveImageExtension(artifactId, source, provider.document),
      ),
      Collaboration.configure({ document: provider.document, field: liveSlidesField }),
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
  return (
    editor && (
      <Deck
        editor={editor}
        editable={editable}
        author={author}
        provider={provider}
        artifactId={artifactId}
        viewKey={viewKey}
        source={source}
        shareExportUrl={shareExportUrl}
      />
    )
  );
}

function ConnectedDeck(props: LiveEditorProps) {
  const { artifactId, permission, sync, onSync, shareExportUrl } = props;
  const [room, setRoom] = useState<{ provider: HocuspocusProvider; author: boolean }>();
  const [state, setState] = useState<LiveSyncState>();
  const [restored, setRestored] = useState(false);
  const notify = useEffectEvent((next: LiveSyncState) => onSync?.(next));
  const kind = sync?.kind;
  const reference =
    sync?.kind === 'public' ? sync.selector : sync?.kind === 'protected' ? sync.shareId : undefined;
  useEffect(() => {
    if (!kind) return;
    const source =
      kind === 'member'
        ? ({ kind } as const)
        : kind === 'public' && reference !== undefined
          ? ({ kind, selector: reference } as const)
          : kind === 'protected' && reference !== undefined
            ? ({ kind, shareId: reference } as const)
            : undefined;
    if (!source) return;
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
  }, [artifactId, kind, permission, reference]);

  if (!room)
    return (
      <p className="slides-empty">
        {state?.connection === 'offline' ? 'Deck unavailable while offline.' : 'Loading deck…'}
      </p>
    );
  return (
    <>
      {restored && (
        <output className="doc-restored">This deck was restored to an earlier revision.</output>
      )}
      <DeckEditor
        key={room.provider.document.clientID}
        provider={room.provider}
        artifactId={artifactId}
        viewKey={editorViewKey(props)}
        source={sync}
        shareExportUrl={shareExportUrl}
        author={room.author}
        editable={state?.connection === 'connected' && state.permission === 'edit'}
      />
    </>
  );
}

function SnapshotDeck({
  snapshot,
  artifactId,
  viewKey,
  source,
  shareExportUrl,
}: {
  snapshot: JSONContent;
  artifactId: string;
  viewKey: string;
  source: LiveEditorProps['sealedSource'];
  shareExportUrl: string | undefined;
}) {
  const slots = useSealedSlotSource(source);
  const editor = useEditor({
    immediatelyRender: false,
    injectCSS: false,
    editable: false,
    content: snapshot,
    editorProps: {
      attributes: {
        'aria-label': 'Slide canvas',
        class: 'doc-content slides-content',
        role: 'document',
      },
    },
    extensions: [
      ...liveSlidesExtensions(
        { updateDocument: false },
        SlideChartExtension,
        liveImageExtension(artifactId, source),
      ),
      protectOtherSlides,
    ],
  });
  return (
    editor && (
      <Deck
        editor={editor}
        editable={false}
        author={false}
        artifactId={artifactId}
        viewKey={viewKey}
        source={slots}
        shareExportUrl={shareExportUrl}
      />
    )
  );
}

function validSnapshot(value: unknown): JSONContent | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  try {
    const document = liveSlidesSchema().nodeFromJSON(value);
    if (document.type.name !== 'doc') return undefined;
    document.check();
    return document.toJSON() as JSONContent;
  } catch {
    return undefined;
  }
}

export const editor: LiveEditorModule = {
  mount(container, props) {
    if (props.sync === undefined && props.snapshot === undefined)
      return placeholder.mount(container, props);
    const stage = container.appendChild(document.createElement('div'));
    stage.className = 'slides-editor';
    const root = createRoot(stage);
    const update = (next: LiveEditorProps) => {
      const snapshot = validSnapshot(next.snapshot);
      root.render(
        next.snapshot === undefined ? (
          <ConnectedDeck {...next} />
        ) : snapshot === undefined ? (
          <output>The sealed deck is unavailable.</output>
        ) : (
          <SnapshotDeck
            snapshot={snapshot}
            artifactId={next.artifactId}
            viewKey={editorViewKey(next)}
            source={next.sealedSource}
            shareExportUrl={next.shareExportUrl}
          />
        ),
      );
    };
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
