import { setTimeout as delay } from 'node:timers/promises';

const cursorLeadMs = 300;
const stepDelayMs = 75;
const maxPacingMs = 5_000;
const maxBatches = 1 + Math.floor((maxPacingMs - cursorLeadMs) / stepDelayMs);

export function agentBatchSize(stepCount: number): number {
  return Math.ceil(stepCount / maxBatches);
}

export function waitForAgentCursor(leading: boolean, signal?: AbortSignal): Promise<void> {
  return delay(leading ? cursorLeadMs : stepDelayMs, undefined, { signal });
}
