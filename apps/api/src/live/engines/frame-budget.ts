const MAX_QUEUE_BYTES = 2 * 1024 * 1024;
const MAX_QUEUE_FRAMES = 128;
const RATE_PER_SECOND = 32;
const RATE_BURST = 128;

export function createFrameBudget(maxQueueBytes = MAX_QUEUE_BYTES, now = () => performance.now()) {
  let queuedBytes = 0;
  let queuedFrames = 0;
  let tokens = RATE_BURST;
  let at = now();
  return {
    accept(bytes: number): boolean {
      const current = now();
      tokens = Math.min(RATE_BURST, tokens + ((current - at) * RATE_PER_SECOND) / 1_000);
      at = current;
      if (tokens < 1 || queuedFrames >= MAX_QUEUE_FRAMES || queuedBytes + bytes > maxQueueBytes)
        return false;
      tokens -= 1;
      queuedBytes += bytes;
      queuedFrames += 1;
      return true;
    },
    release(bytes: number, frames = 1): void {
      queuedBytes -= bytes;
      queuedFrames -= frames;
    },
  };
}
