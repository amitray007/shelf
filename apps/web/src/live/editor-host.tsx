import { lazy, Suspense, useEffect, useEffectEvent, useRef } from 'react';

import type {
  LiveEditorModule,
  LiveEditorProps,
  LiveType,
  MountedLiveEditor,
} from './editor-module.js';

import { editorViewKey } from './view-state.js';

const editorLoaders = {
  doc: () => import('./editors/slides/entry.js').then(({ docEditor }) => ({ editor: docEditor })),
  sheet: () => import('./editors/sheet/editor.js'),
  slides: () =>
    import('./editors/slides/entry.js').then(({ slidesEditor }) => ({ editor: slidesEditor })),
  data: () => import('./editors/data/editor.js'),
  board: () => import('./editors/board/editor.js'),
} satisfies Record<LiveType, () => Promise<{ editor: LiveEditorModule }>>;

export function isLiveType(value: unknown): value is LiveType {
  return typeof value === 'string' && Object.hasOwn(editorLoaders, value);
}

function EditorHost({
  editor,
  props,
}: {
  readonly editor: LiveEditorModule;
  readonly props: LiveEditorProps;
}) {
  const container = useRef<HTMLDivElement>(null);
  const mounted = useRef<MountedLiveEditor | null>(null);
  const initialProps = useEffectEvent(() => props);

  useEffect(() => {
    if (container.current === null) return;
    const instance = editor.mount(container.current, initialProps());
    mounted.current = instance;
    return () => {
      mounted.current = null;
      instance.dispose();
    };
  }, [editor]);

  useEffect(() => {
    mounted.current?.update(props);
  }, [props]);

  return <div className="live-editor-container" ref={container} />;
}

function lazyEditor(load: () => Promise<{ editor: LiveEditorModule }>) {
  const Editor = lazy(async () => {
    const { editor } = await load();
    return {
      default: (props: LiveEditorProps) => (
        <EditorHost editor={editor} key={editorViewKey(props)} props={props} />
      ),
    };
  });
  return (props: LiveEditorProps) => (
    <Suspense fallback={<output>Loading editor…</output>}>
      <Editor {...props} />
    </Suspense>
  );
}

export const liveEditors = {
  doc: lazyEditor(editorLoaders.doc),
  sheet: lazyEditor(editorLoaders.sheet),
  slides: lazyEditor(editorLoaders.slides),
  data: lazyEditor(editorLoaders.data),
  board: lazyEditor(editorLoaders.board),
} satisfies Record<LiveType, React.ComponentType<LiveEditorProps>>;
