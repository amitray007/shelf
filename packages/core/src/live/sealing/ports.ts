import type { StoredFolderEntry, StoredFolderFileEntry } from '../../folders/snapshot.js';
import type { SealedContent } from '../../publishing/ports.js';
import type {
  LiveEpoch,
  LiveJournalEntry,
  LiveSettings,
  LiveSlotReference,
  LiveSlotRepository,
  LiveState,
  LiveStep,
} from '../model.js';

export interface LiveSnapshot {
  state: Uint8Array;
  /** State before seal-only cleanup, when a later journal entry can still depend on it. */
  replayState?: Uint8Array;
  /** Canonical JSON bytes for the viewer export. */
  content: Uint8Array;
  assets: readonly string[];
  slots: readonly LiveSlotReference[];
}

export interface LiveSnapshotInput {
  settings: LiveSettings;
  state: LiveState;
  tail: readonly LiveJournalEntry[];
  sequence: number;
}

export interface LiveSnapshotSource {
  slotNames?(input: LiveSnapshotInput): Iterable<string>;
  /** Reconstruct exactly sequence from the supplied base and journal prefix. */
  snapshot(
    input: LiveSnapshotInput & { slots?: Pick<LiveSlotRepository, 'readSlotVersion'> },
  ): Promise<LiveSnapshot>;
}

export interface StoredLiveSnapshot {
  artifactId: string;
  revisionId: string;
  manifest: SealedContent;
  contentHash: string;
  entries: readonly StoredFolderEntry[];
  contributors?: readonly string[];
  steps?: readonly LiveStep[];
  actors?: readonly { actorId: string; displayName: string; kind: 'human' | 'agent' }[];
}

export interface LiveSnapshotRepository {
  latestSnapshotEntries(artifactId: string): Promise<readonly StoredFolderEntry[]>;
  readLiveSnapshot(
    artifactId: string,
    revisionId: string,
    options?: { includeActors?: boolean },
  ): Promise<StoredLiveSnapshot | undefined>;
  /** Called inside the live artifact transaction. */
  insertLiveSnapshot(
    input: StoredLiveSnapshot & {
      actorId: string;
      workspaceId?: string;
      title?: string;
      description?: string;
      sourceRevisionId?: string;
    },
  ): Promise<void>;
  registerLiveAsset(
    input: LiveEpoch & {
      path: string;
      mediaType: string;
      content: SealedContent;
      maxTotalBytes?: number;
    },
  ): Promise<SealedContent>;
  readLiveAsset(artifactId: string, path: string): Promise<StoredFolderFileEntry | undefined>;
}
