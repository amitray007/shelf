import { DEFAULT_POSTGRES_MAX_CONNECTIONS } from '@shelf/postgres';
import type { FastifyInstance } from 'fastify';

export class LiveSlotCaptureBusyError extends Error {
  override name = 'LiveSlotCaptureBusyError';
}

function createLimiter(poolSize: number) {
  // Leave half the pool for writes, and keep a memory bound on large pools.
  const limit = Math.max(1, Math.min(8, Math.floor(poolSize / 2)));
  let active = 0;
  return async <Result>(capture: () => Promise<Result>) => {
    if (active >= limit) throw new LiveSlotCaptureBusyError();
    active++;
    try {
      return await capture();
    } finally {
      active--;
    }
  };
}

const limiters = new WeakMap<FastifyInstance, ReturnType<typeof createLimiter>>();

export function liveSlotCaptureLimiter(app: FastifyInstance, poolSize?: number) {
  const limiter = limiters.get(app) ?? createLimiter(poolSize || DEFAULT_POSTGRES_MAX_CONNECTIONS);
  limiters.set(app, limiter);
  return limiter;
}
