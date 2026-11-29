export type LiveType = 'doc' | 'sheet' | 'slides' | 'data' | 'board';

export type LivePermission = 'edit' | 'read-only';
export type LiveConnection = 'connecting' | 'connected' | 'offline';

interface Participant {
  readonly id: string;
  readonly name: string;
}

export type LiveParticipant =
  | (Participant & { readonly kind: 'human' })
  | (Participant & { readonly kind: 'agent'; readonly status: string });

export interface LiveEditorProps {
  readonly artifactId: string;
  readonly liveType: LiveType;
  readonly connection: LiveConnection;
  readonly presence: readonly LiveParticipant[];
  readonly permission: LivePermission;
}

export interface MountedLiveEditor {
  update(props: LiveEditorProps): void;
  dispose(): void;
}

export interface LiveEditorModule {
  mount(container: HTMLElement, props: LiveEditorProps): MountedLiveEditor;
}
