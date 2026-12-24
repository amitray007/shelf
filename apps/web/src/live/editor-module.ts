import type { LiveViewContext } from './view-state.js';

export type LiveType = 'doc' | 'sheet' | 'slides' | 'data' | 'board';

export type LivePermission = 'edit' | 'read-only';
export type LiveConnection = 'connecting' | 'connected' | 'offline';

interface Participant {
  readonly id: string;
  readonly name: string;
}

// Only members publish presence. Visitor access is modeled separately in LiveSyncSource.
export type LiveParticipant =
  | (Participant & { readonly kind: 'human' })
  | (Participant & { readonly kind: 'agent'; readonly status: string });

export type LiveSyncSource =
  | { readonly kind: 'member' }
  | { readonly kind: 'protected'; readonly shareId: string }
  | { readonly kind: 'public'; readonly selector: string };

export interface LiveSyncState {
  readonly connection: LiveConnection;
  readonly permission: LivePermission;
  readonly presence: readonly LiveParticipant[];
  readonly save: {
    readonly editedThrough: number | null;
    readonly persistedThrough: number | null;
  };
  readonly lostEdits: boolean;
  /** The editor holds typed input that it has not written to the document. */
  readonly pendingInput?: boolean;
  readonly editNotice?: string | undefined;
}

export interface SealedDataSource {
  readonly kind: 'sealed';
  entryUrl(path: string): string;
}

export interface LiveEditorProps {
  readonly sync?: LiveSyncSource;
  readonly sealedSource?: SealedDataSource;
  readonly shareExportUrl?: string;
  readonly snapshot?: Readonly<Record<string, unknown>>;
  readonly boardLicenseKey?: string;
  readonly onSync?: (state: LiveSyncState) => void;
  readonly viewContext?: LiveViewContext;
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
