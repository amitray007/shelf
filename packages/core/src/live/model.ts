import type { LiveRestoreRecords } from './restore/service.js';
import type { LiveSnapshotRepository } from './sealing/ports.js';
import type { LiveMemberAuthority } from './tickets/index.js';
import type { LiveEditMode, LiveSlotDeclaration, LiveSlotRow, LiveType } from '@shelf/contracts';

export interface LiveSettings {
  artifactId: string;
  liveType: LiveType;
  editMode: LiveEditMode;
  engineVersion: string;
  epoch: number;
}

export interface LiveArtifactHeader {
  title: string;
  latestSealedRevisionId: string | null;
}

export interface LiveEpoch {
  artifactId: string;
  epoch: number;
}

export interface LiveGroupBoundary extends LiveEpoch {
  throughSequence: number;
}

export interface LiveState extends LiveEpoch {
  state: Uint8Array;
  committedSequence: number;
  compactedThroughSequence: number;
  updatedAt: Date;
}

export interface LiveUpdate extends LiveEpoch {
  actorId: string;
  update: Uint8Array;
}

export interface LiveJournalEntry extends LiveUpdate {
  sequence: number;
  createdAt: Date;
}

export interface LiveEditOperationKey extends LiveEpoch {
  actorId: string;
  idempotencyKey: string;
}

export interface LiveEditOperation extends LiveEditOperationKey {
  requestHash: string;
  committedProgress: number;
  committedSequence?: number;
  plan?: readonly string[];
  status: 'pending' | 'complete' | 'conflict';
}

export interface LiveGroup extends LiveEpoch {
  groupId: string;
  openedAt: Date;
  lastEditAt: Date;
  throughSequence?: number;
  frozenSlots?: readonly LiveSlotReference[];
  sealedAt: Date | null;
  sealedRevisionId: string | null;
}

export interface LiveStep {
  stepId: string;
  groupId: string;
  actorId: string;
  firstSequence?: number;
  startedAt: Date;
  endedAt: Date;
}

export type LiveSlot = Required<LiveSlotDeclaration> & { artifactId: string };
export type LiveSlotKey = Pick<LiveSlot, 'artifactId' | 'slotName'>;
export interface LiveSlotHead {
  slotName: string;
  version: number | null;
  createdAt: Date | null;
  staleAfter: number | null;
}
export interface LiveSlotReference {
  slotName: string;
  version: number;
}
export type LiveSlotPayload =
  | { inlineRows: LiveSlotRow[] }
  | { contentId: string; contentHash: string; byteCount: number };

export type LiveSlotPush = LiveSlotKey & {
  actorId: string;
  idempotencyKey: string;
  /** Hash of the canonical incoming rows, independent of their storage representation. */
  requestHash: string;
  payload: LiveSlotPayload;
  rowCount: number;
};

export type LiveSlotVersion = LiveSlotPush & { version: number; createdAt: Date };
export type LiveSlotVersionSummary = Pick<
  LiveSlotVersion,
  'version' | 'rowCount' | 'actorId' | 'createdAt'
>;
export type LiveSlotSummary = Omit<LiveSlot, 'artifactId' | 'schema'> & {
  latestVersion: Pick<LiveSlotVersion, 'version' | 'rowCount'> | null;
  createdAt: LiveSlotHead['createdAt'];
};

export interface LiveSettingsRepository {
  initialize(input: Omit<LiveSettings, 'epoch'> & { state: Uint8Array }): Promise<LiveSettings>;
  getSettings(artifactId: string): Promise<LiveSettings | undefined>;
  getArtifactHeader(artifactId: string): Promise<LiveArtifactHeader | undefined>;
  setEditMode(input: LiveEpoch & { editMode: LiveEditMode }): Promise<LiveSettings>;
}

export interface LiveStateRepository {
  append(input: LiveUpdate): Promise<number>;
  readState(
    artifactId: string,
    throughSequence?: number,
  ): Promise<{ state: LiveState; tail: LiveJournalEntry[] } | undefined>;
  compact(input: LiveEpoch & { state: Uint8Array; throughSequence: number }): Promise<void>;
  commitSnapshot(
    input: LiveEpoch & { state: Uint8Array; expectedSequence: number },
  ): Promise<number>;
  bumpEpoch(input: LiveEpoch & { state: Uint8Array }): Promise<number>;
}

export interface LiveEditOperationRepository {
  beginOperation(
    input: LiveEditOperationKey & {
      requestHash: string;
      preparePlan?: () => Promise<readonly string[]>;
    },
  ): Promise<LiveEditOperation>;
  recordProgress(input: LiveEditOperation): Promise<LiveEditOperation>;
}

export interface LiveGroupRepository {
  openGroup(input: LiveEpoch & { groupId: string; openedAt: Date }): Promise<LiveGroup>;
  listOpenGroups(
    installationId: string,
    options?: { includeTrashed?: boolean },
  ): Promise<LiveGroup[]>;
  lastGroupedSequence(input: LiveEpoch): Promise<number>;
  getOpenGroup(artifactId: string): Promise<LiveGroup | undefined>;
  getFrozenGroup(artifactId: string): Promise<LiveGroup | undefined>;
  freezeGroup(group: LiveGroup, slots: readonly LiveSlotReference[]): Promise<LiveGroup>;
  reopenGroupForRepair(group: LiveGroup): Promise<LiveGroup | undefined>;
  readFrozenBoardState(group: LiveGroup): Promise<Uint8Array | undefined>;
  extendGroup(
    input: LiveEpoch & { groupId: string; lastEditAt: Date; throughSequence?: number },
  ): Promise<LiveGroup>;
  sealGroup(
    input: LiveEpoch & { groupId: string; sealedAt: Date; revisionId: string | null },
  ): Promise<LiveGroup>;
  recordStep(input: LiveEpoch & LiveStep): Promise<LiveStep>;
  listSteps(groupId: string): Promise<LiveStep[]>;
}

export interface LiveSlotRepository {
  declareSlot(input: LiveSlotKey & LiveSlotDeclaration): Promise<LiveSlot>;
  findUndeclaredSlot(artifactId: string, slotNames: readonly string[]): Promise<string | undefined>;
  getSlot(input: LiveSlotKey): Promise<LiveSlot | undefined>;
  listSlotSummaries(artifactId: string, slotName?: string): Promise<LiveSlotSummary[]>;
  listSlotVersions(
    input: LiveSlotKey & { before?: number; limit: number },
  ): Promise<LiveSlotVersionSummary[]>;
  listSlotHeads(artifactId: string, names: readonly string[]): Promise<LiveSlotHead[]>;
  pushSlotVersion(input: LiveSlotPush): Promise<{ version: LiveSlotVersion; replayed: boolean }>;
  findSlotPush(
    input: Pick<
      LiveSlotPush,
      'artifactId' | 'slotName' | 'actorId' | 'idempotencyKey' | 'requestHash'
    >,
  ): Promise<LiveSlotVersion | undefined>;
  readSlotVersion(input: LiveSlotKey & { version?: number }): Promise<LiveSlotVersion | undefined>;
  readSlotReferences(
    artifactId: string,
    slotNames: readonly string[],
  ): Promise<LiveSlotReference[]>;
}

export interface LivePreparedImport {
  state: Uint8Array;
  register(
    repository: Pick<LiveRepositories, 'registerLiveAsset'>,
    key: LiveEpoch,
  ): Promise<ReadonlySet<string>>;
  discard(retained: ReadonlySet<string>): Promise<void>;
  discardAfterFailure(
    repository: Pick<LiveRepositories, 'transaction'>,
    artifactId: string,
  ): Promise<void>;
}

export interface LiveRepositories
  extends
    LiveSettingsRepository,
    LiveStateRepository,
    LiveEditOperationRepository,
    LiveGroupRepository,
    LiveSlotRepository,
    LiveSnapshotRepository,
    LiveRestoreRecords {
  isMemberAuthorityActive(
    authority: Pick<LiveMemberAuthority, 'kind' | 'id' | 'installationId' | 'actorId'>,
  ): Promise<boolean>;
  /** Use the supplied repositories for changes that must commit with the engine update. */
  transaction<Result>(
    artifactId: string,
    work: (repositories: LiveRepositories) => Promise<Result>,
    options?: { offlineSeal?: boolean },
  ): Promise<Result>;
  /** Select against one committed snapshot and retain selected slot payloads through consumption. */
  withSlotRead<Selection, Result>(
    select: (repositories: LiveSlotReadRepositories) => Promise<Selection>,
    consume: (selection: Selection) => Promise<Result>,
  ): Promise<Result>;
}

export type LiveSlotReadRepositories = Pick<
  LiveRepositories,
  | 'getSettings'
  | 'getArtifactHeader'
  | 'getOpenGroup'
  | 'readState'
  | 'getSlot'
  | 'listSlotSummaries'
  | 'listSlotHeads'
  | 'listSlotVersions'
  | 'readSlotVersion'
>;
