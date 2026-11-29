import { useEffect, useEffectEvent, useRef } from 'react';

import { lazyModule } from '../components/lazy-module.js';
import type {
  LiveEditorModule,
  LiveEditorProps,
  LiveType,
  MountedLiveEditor,
} from './editor-module.js';

const placeholder = () => import('./placeholder-editor.js');

const editorLoaders = {
  doc: () => import('./editors/doc/editor.js'),
  sheet: placeholder,
  slides: placeholder,
  data: placeholder,
  board: placeholder,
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
  return lazyModule(
    async () => {
      const { editor } = await load();
      return (props: LiveEditorProps) => (
        <EditorHost editor={editor} key={props.artifactId} props={props} />
      );
    },
    <output>Loading editor…</output>,
  );
}

export const liveEditors = {
  doc: lazyEditor(editorLoaders.doc),
  sheet: lazyEditor(editorLoaders.sheet),
  slides: lazyEditor(editorLoaders.slides),
  data: lazyEditor(editorLoaders.data),
  board: lazyEditor(editorLoaders.board),
} satisfies Record<LiveType, React.ComponentType<LiveEditorProps>>;
