import { randomUUID } from 'node:crypto';

import { ShelfCoreError } from '../../errors.js';
import type { LiveEpoch, LiveGroup, LiveRepositories } from '../model.js';
import type { LiveSealer } from '../sealing/service.js';

export interface CommittedLiveUpdate extends LiveEpoch {
  sequence: number;
  actorId: string;
  at: Date;
}

export interface LiveUpdateSink {
  onCommittedUpdate(update: CommittedLiveUpdate): Promise<void>;
}

export interface LiveGroupingOptions {
  idleMs: number;
  maxWindowMs: number;
  handoffMs: number;
}

export interface LiveGroupingService extends LiveUpdateSink {
  /** Rejects edit admissions while a group from the previous process is recovering. */
  assertWritable(artifactId: string): void;
  /** Board commits call this before replacing the previous committed snapshot. */
  prepareUpdate(
    repositories: LiveRepositories,
    update: Omit<CommittedLiveUpdate, 'sequence'>,
  ): Promise<void>;
  /** Use inside the same transaction as the engine update. Notify the sink after commit. */
  recordUpdate(repositories: LiveRepositories, update: CommittedLiveUpdate): Promise<void>;
  checkpoint(input: LiveEpoch): Promise<string | null>;
  sealBeforeTrash(repositories: LiveRepositories, artifactId: string): Promise<void>;
  sealAfterRecovery(input: LiveEpoch): Promise<void>;
  /** Gateway port for sealing when the last writer leaves. */
  lastEditorDisconnected(input: LiveEpoch): Promise<string | null>;
  sweepOrphans(installationId: string, options?: { offline?: boolean }): Promise<string[]>;
  close(): void;
  drain(): Promise<void>;
}

interface LiveGroupingDependencies {
  repositories: LiveRepositories;
  sealer: LiveSealer;
  now: () => Date;
  schedule: (delayMs: number, run: () => Promise<void>) => () => void;
  onError: (error: unknown) => void;
  options?: Partial<LiveGroupingOptions>;
}

export const defaultLiveGroupingOptions: Readonly<LiveGroupingOptions> = {
  idleMs: 120_000,
  maxWindowMs: 1_800_000,
  handoffMs: 15_000,
};

function conflict(message: string): ShelfCoreError {
  return new ShelfCoreError('LIVE_EDIT_CONFLICT', message, { retryable: false });
}

function artifactMissing(error: unknown): boolean {
  return error instanceof ShelfCoreError && error.code === 'ARTIFACT_NOT_FOUND';
}

export function createLiveGroupingService(
  dependencies: LiveGroupingDependencies,
): LiveGroupingService {
  const { repositories, sealer, now, schedule, onError } = dependencies;
  const options = { ...defaultLiveGroupingOptions, ...dependencies.options };
  if (
    Object.values(options).some(
      (duration) => !Number.isSafeInteger(duration) || duration <= 0 || duration > 2_147_483_647,
    )
  ) {
    throw new Error('Live grouping durations must be positive timer-safe integers.');
  }
  const timers = new Map<string, { at: number; cancel(): void }>();
  const retries = new Map<
    string,
    { groupId: string; delay: number; at: number; keepOpen: boolean }
  >();
  const running = new Map<string, Promise<unknown>>();
  const orphaned = new Set<string>();
  let closed = false;

  function deadline(group: LiveGroup): number {
    return Math.min(
      group.openedAt.getTime() + options.maxWindowMs,
      group.lastEditAt.getTime() + options.idleMs,
    );
  }

  function retry(group: LiveGroup) {
    const pending = retries.get(group.artifactId);
    return pending?.groupId === group.groupId ? pending : undefined;
  }

  function reportSealFailure(group: LiveGroup, error: unknown, keepOpen = false): void {
    if (closed) return;
    if (artifactMissing(error)) {
      cancelTimer(group.artifactId);
      clearRetry(group);
      orphaned.delete(group.artifactId);
      return;
    }
    const delay = Math.min((retry(group)?.delay ?? 500) * 2, 60_000);
    const at = now().getTime() + delay;
    retries.set(group.artifactId, { groupId: group.groupId, delay, at, keepOpen });
    armTimer(group, at);
    onError(
      orphaned.has(group.artifactId)
        ? new Error(`Could not seal live edit group ${group.groupId}.`, { cause: error })
        : error,
    );
  }

  async function handleSealFailure(group: LiveGroup, error: unknown): Promise<void> {
    if (error instanceof ShelfCoreError && error.code === 'LIVE_STATE_TOO_LARGE') {
      // An older server may have stored a state that needs an edit before it can seal.
      // Reopen only the newest group so no later boundary or contributor is discarded.
      try {
        const reopened = await repositories.transaction(group.artifactId, (transaction) =>
          transaction.reopenLatestGroup(group),
        );
        if (reopened) orphaned.delete(group.artifactId);
        reportSealFailure(group, error, reopened);
      } catch (reopenError) {
        reportSealFailure(group, reopenError);
      }
      return;
    }
    reportSealFailure(group, error);
  }

  function clearRetry(group: LiveGroup): void {
    if (retry(group) !== undefined) retries.delete(group.artifactId);
  }

  async function prepareUpdate(
    transaction: LiveRepositories,
    update: Omit<CommittedLiveUpdate, 'sequence'>,
  ): Promise<void> {
    await groupForUpdate(transaction, update);
  }

  async function groupForUpdate(
    transaction: LiveRepositories,
    update: Omit<CommittedLiveUpdate, 'sequence'>,
  ): Promise<LiveGroup | undefined> {
    assertWritable(update.artifactId);
    const group = await transaction.getOpenGroup(update.artifactId);
    if (group === undefined || group.epoch !== update.epoch) return;
    if (retry(group)?.keepOpen === true) return group;
    const lastStep = (await transaction.listSteps(group.groupId)).at(-1);
    const handoff =
      lastStep !== undefined &&
      lastStep.actorId !== update.actorId &&
      update.at.getTime() - group.lastEditAt.getTime() >= options.handoffMs;
    if (!handoff && update.at.getTime() < deadline(group)) return group;
    await sealer.freeze(transaction, group);
  }

  function assertWritable(artifactId: string): void {
    if (!orphaned.has(artifactId)) return;
    throw new ShelfCoreError(
      'SERVICE_UNAVAILABLE',
      'This artifact is recovering its previous edit group. Retry shortly.',
      { retryable: true },
    );
  }

  async function recordUpdate(
    transaction: LiveRepositories,
    update: CommittedLiveUpdate,
  ): Promise<void> {
    const { artifactId, epoch, actorId, sequence, at } = update;
    if ((await transaction.getSettings(artifactId))?.epoch !== epoch) return;
    const lastSequence = await transaction.lastGroupedSequence(update);
    if (sequence <= lastSequence) return;
    if (sequence !== lastSequence + 1)
      throw conflict('Live grouping updates arrived out of sequence.');
    const group =
      (await groupForUpdate(transaction, update)) ??
      (await transaction.openGroup({
        artifactId,
        epoch,
        groupId: randomUUID(),
        openedAt: at,
      }));
    const editAt = new Date(Math.max(at.getTime(), group.lastEditAt.getTime()));
    const lastStep = (await transaction.listSteps(group.groupId)).at(-1);
    const step =
      lastStep?.actorId === actorId
        ? { ...lastStep, endedAt: editAt }
        : {
            groupId: group.groupId,
            stepId: randomUUID(),
            actorId,
            startedAt: editAt,
            endedAt: editAt,
            firstSequence: sequence,
          };
    await transaction.recordStep({ ...step, artifactId, epoch });
    await transaction.extendGroup({
      artifactId,
      epoch,
      groupId: group.groupId,
      lastEditAt: editAt,
      throughSequence: sequence,
    });
  }

  function cancelTimer(artifactId: string): void {
    timers.get(artifactId)?.cancel();
    timers.delete(artifactId);
  }

  async function armNext(artifactId: string): Promise<void> {
    if (closed || running.has(artifactId)) return;
    const frozen = await repositories.getFrozenGroup(artifactId);
    if (closed || running.has(artifactId)) return;
    const group = frozen ?? (await repositories.getOpenGroup(artifactId));
    if (closed || running.has(artifactId)) return;
    if (group === undefined) {
      cancelTimer(artifactId);
      retries.delete(artifactId);
      orphaned.delete(artifactId);
      return;
    }
    armTimer(
      group,
      retry(group)?.at ??
        (frozen !== undefined || orphaned.has(artifactId) ? now().getTime() : deadline(group)),
    );
  }

  function armTimer(group: LiveGroup, at: number) {
    const { artifactId } = group;
    const armed = timers.get(artifactId);
    if (armed !== undefined && armed.at <= at) return;
    cancelTimer(artifactId);
    const timer = { at, cancel: (): void => undefined };
    timers.set(artifactId, timer);
    timer.cancel = schedule(Math.max(0, at - now().getTime()), async () => {
      if (timers.get(artifactId) !== timer) return;
      timers.delete(artifactId);
      await run(artifactId, () => sealAutomatically(group));
    });
  }

  function run<T>(artifactId: string, work: () => Promise<T>): Promise<T> {
    const prior = running.get(artifactId);
    const next = Promise.resolve(prior)
      .catch(() => undefined)
      .then(work);
    running.set(artifactId, next);
    return next.finally(async () => {
      if (running.get(artifactId) !== next) return;
      running.delete(artifactId);
      await armNext(artifactId).catch(onError);
    });
  }

  async function sealAutomatically(fallback: LiveGroup): Promise<void> {
    if (closed) return;
    const { artifactId } = fallback;
    let attempted = fallback;
    try {
      const group = await repositories.transaction(artifactId, async (transaction) => {
        const pending = await transaction.getFrozenGroup(artifactId);
        if (pending !== undefined) return pending;
        const current = await transaction.getOpenGroup(artifactId);
        if (
          current === undefined ||
          now().getTime() <
            (retry(current)?.at ?? (orphaned.has(artifactId) ? 0 : deadline(current)))
        )
          return undefined;
        return sealer.freeze(transaction, current);
      });
      if (group === undefined || now().getTime() < (retry(group)?.at ?? 0)) return;
      attempted = group;
      await sealer.seal(repositories, group, now(), { background: true });
      clearRetry(group);
    } catch (error) {
      await handleSealFailure(attempted, error);
    }
  }

  async function sealFrozen(
    artifactId: string,
    through: number,
    automatic = false,
  ): Promise<string[]> {
    const revisions: string[] = [];
    for (;;) {
      if (closed) break;
      const group = await repositories.getFrozenGroup(artifactId);
      if (group === undefined || (group.throughSequence ?? 0) > through) break;
      if (automatic && now().getTime() < (retry(group)?.at ?? 0)) break;
      try {
        const revision = await sealer.seal(repositories, group, now(), { background: true });
        if (revision !== null) revisions.push(revision);
        clearRetry(group);
      } catch (error) {
        await handleSealFailure(group, error);
        if (!automatic) throw error;
        break;
      }
    }
    return revisions;
  }

  async function freezeOpen(
    transaction: LiveRepositories,
    input: LiveEpoch,
    respectRetry = false,
  ): Promise<void> {
    const open = await transaction.getOpenGroup(input.artifactId);
    if (open?.epoch === input.epoch && (!respectRetry || retry(open) === undefined))
      await sealer.freeze(transaction, open);
  }

  async function checkpoint(input: LiveEpoch, automatic = false): Promise<string | null> {
    const { artifactId } = input;
    if (closed) return null;
    const through = await repositories.transaction(artifactId, async (transaction) => {
      if ((await transaction.getSettings(artifactId))?.epoch !== input.epoch) return undefined;
      await freezeOpen(transaction, input, automatic);
      return transaction.lastGroupedSequence(input);
    });
    if (through === undefined) return null;
    return run(
      artifactId,
      async () => (await sealFrozen(artifactId, through, automatic)).at(-1) ?? null,
    );
  }

  async function sealInTransaction(
    transaction: LiveRepositories,
    input: LiveEpoch,
  ): Promise<string[]> {
    await freezeOpen(transaction, input);
    const revisions: string[] = [];
    for (
      let group = await transaction.getFrozenGroup(input.artifactId);
      group;
      group = await transaction.getFrozenGroup(input.artifactId)
    ) {
      const revision = await sealer.seal(transaction, group, now());
      if (revision !== null) revisions.push(revision);
    }
    return revisions;
  }

  return {
    assertWritable,
    prepareUpdate,
    recordUpdate,
    onCommittedUpdate: ({ artifactId }) => armNext(artifactId),
    checkpoint,
    async sealBeforeTrash(transaction, artifactId) {
      const settings = await transaction.getSettings(artifactId);
      if (settings !== undefined) await sealInTransaction(transaction, settings);
    },
    async sealAfterRecovery(input) {
      cancelTimer(input.artifactId);
      retries.delete(input.artifactId);
      try {
        await checkpoint(input, true);
      } catch (error) {
        if (artifactMissing(error)) return;
        await armNext(input.artifactId).catch(onError);
        throw error;
      }
    },
    lastEditorDisconnected: (input) => checkpoint(input, true),
    async sweepOrphans(installationId, sweepOptions) {
      const offline = sweepOptions?.offline === true;
      const revisions: string[] = [];
      const groups = await repositories.listOpenGroups(installationId, { includeTrashed: offline });
      const artifacts = new Map(groups.map((group) => [group.artifactId, group]));
      for (const group of artifacts.values()) {
        if (offline) {
          revisions.push(
            ...(await repositories.transaction(
              group.artifactId,
              (transaction) => sealInTransaction(transaction, group),
              { offlineSeal: true },
            )),
          );
          continue;
        }
        orphaned.add(group.artifactId);
        try {
          await repositories.transaction(group.artifactId, (transaction) =>
            freezeOpen(transaction, group),
          );
          revisions.push(
            ...(await run(group.artifactId, () =>
              sealFrozen(group.artifactId, Number.MAX_SAFE_INTEGER, true),
            )),
          );
        } catch (error) {
          reportSealFailure(group, error);
          await armNext(group.artifactId);
        }
      }
      return revisions;
    },
    close() {
      closed = true;
      retries.clear();
      for (const artifactId of timers.keys()) cancelTimer(artifactId);
    },
    async drain() {
      await Promise.allSettled(running.values());
    },
  };
}
