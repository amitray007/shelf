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
  /** Board commits call this before replacing the previous committed snapshot. */
  prepareUpdate(
    repositories: LiveRepositories,
    update: Omit<CommittedLiveUpdate, 'sequence'>,
  ): Promise<void>;
  /** Use inside the same transaction as the engine update. Notify the sink after commit. */
  recordUpdate(repositories: LiveRepositories, update: CommittedLiveUpdate): Promise<void>;
  checkpoint(input: LiveEpoch): Promise<string | null>;
  /** Gateway port for sealing when the last writer leaves. */
  lastEditorDisconnected(input: LiveEpoch): Promise<string | null>;
  sweepOrphans(installationId: string, options?: { offline?: boolean }): Promise<string[]>;
  close(): void;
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
  const timers = new Map<string, { groupId: string; at: number; cancel(): void }>();
  const retries = new Map<string, { groupId: string; delay: number; at: number }>();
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

  function reportSealFailure(group: LiveGroup, error: unknown): void {
    if (closed) return;
    const delay = Math.min((retry(group)?.delay ?? 500) * 2, 60_000);
    retries.set(group.artifactId, { groupId: group.groupId, delay, at: now().getTime() + delay });
    armTimer(group);
    onError(error);
  }

  function clearRetry(group: LiveGroup): void {
    if (retry(group) !== undefined) retries.delete(group.artifactId);
  }

  async function prepareUpdate(
    transaction: LiveRepositories,
    update: Omit<CommittedLiveUpdate, 'sequence'>,
    openGroup?: LiveGroup,
  ): Promise<void> {
    const group = openGroup ?? (await transaction.getOpenGroup(update.artifactId));
    if (group === undefined || group.epoch !== update.epoch || retry(group) !== undefined) return;
    const lastStep = (await transaction.listSteps(group.groupId)).at(-1);
    const handoff =
      lastStep !== undefined &&
      lastStep.actorId !== update.actorId &&
      update.at.getTime() - group.lastEditAt.getTime() >= options.handoffMs;
    if (!handoff && update.at.getTime() < deadline(group)) return;
    try {
      // The outer transaction can still commit the edit if a partially written seal fails.
      await transaction.transaction(
        group.artifactId,
        (savepoint) => sealer.seal(savepoint, group, update.at),
        { savepoint: true },
      );
    } catch (error) {
      reportSealFailure(group, error);
    }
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
    let group = await transaction.getOpenGroup(artifactId);
    if (group !== undefined) {
      await prepareUpdate(transaction, update, group);
      group = await transaction.getOpenGroup(artifactId);
    }
    group ??= await transaction.openGroup({
      artifactId,
      epoch,
      groupId: randomUUID(),
      openedAt: at,
    });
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

  function sealAt(group: LiveGroup): number {
    return retry(group)?.at ?? deadline(group);
  }

  function armTimer(group: LiveGroup): void {
    if (closed) return;
    const at = sealAt(group);
    const armed = timers.get(group.artifactId);
    if (armed?.groupId === group.groupId && armed.at === at) return;
    cancelTimer(group.artifactId);
    const timer = { groupId: group.groupId, at, cancel: (): void => undefined };
    timers.set(group.artifactId, timer);
    timer.cancel = schedule(Math.max(0, at - now().getTime()), async () => {
      if (timers.get(group.artifactId) !== timer) return;
      timers.delete(group.artifactId);
      let attempted = group;
      try {
        const next = await repositories.transaction(group.artifactId, async (transaction) => {
          const current = await transaction.getOpenGroup(group.artifactId);
          if (current === undefined) return undefined;
          if (current.groupId !== group.groupId) clearRetry(group);
          attempted = current;
          const timestamp = now();
          if (timestamp.getTime() < sealAt(current)) return current;
          await sealer.seal(transaction, current, timestamp);
          return undefined;
        });
        if (next === undefined) clearRetry(attempted);
        else if (!timers.has(group.artifactId)) armTimer(next);
      } catch (error) {
        if (error instanceof ShelfCoreError && error.code === 'ARTIFACT_NOT_FOUND') {
          clearRetry(attempted);
          return;
        }
        reportSealFailure(attempted, error);
      }
    });
  }

  async function checkpoint(input: LiveEpoch, automatic = false): Promise<string | null> {
    let attempted: LiveGroup | undefined;
    try {
      const revision = await repositories.transaction(input.artifactId, async (transaction) => {
        const group = await transaction.getOpenGroup(input.artifactId);
        if (group?.epoch !== input.epoch || (automatic && retry(group) !== undefined)) return null;
        attempted = group;
        return sealer.seal(transaction, group, now());
      });
      if (attempted !== undefined) clearRetry(attempted);
      return revision;
    } catch (error) {
      if (!automatic || attempted === undefined) throw error;
      reportSealFailure(attempted, error);
      return null;
    }
  }

  return {
    prepareUpdate,
    recordUpdate,
    async onCommittedUpdate(update) {
      await repositories.transaction(update.artifactId, async (transaction) => {
        await recordUpdate(transaction, update);
      });
      const group = await repositories.getOpenGroup(update.artifactId);
      if (group?.epoch === update.epoch) armTimer(group);
    },
    checkpoint,
    lastEditorDisconnected: (input) => checkpoint(input, true),
    async sweepOrphans(installationId, sweepOptions) {
      const offline = sweepOptions?.offline === true;
      const revisions: string[] = [];
      for (const group of await repositories.listOpenGroups(installationId, {
        includeTrashed: offline,
      })) {
        try {
          const revision = await repositories.transaction(
            group.artifactId,
            async (transaction) => {
              const current = await transaction.getOpenGroup(group.artifactId);
              if (current?.groupId !== group.groupId) return null;
              return sealer.seal(transaction, current, now());
            },
            { offlineSeal: offline },
          );
          if (revision !== null) revisions.push(revision);
        } catch (error) {
          if (offline) throw error;
          reportSealFailure(
            group,
            new Error(`Could not seal live edit group ${group.groupId}.`, { cause: error }),
          );
        }
      }
      return revisions;
    },
    close() {
      closed = true;
      retries.clear();
      for (const artifactId of timers.keys()) cancelTimer(artifactId);
    },
  };
}
