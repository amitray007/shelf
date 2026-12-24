import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import ipaddr from 'ipaddr.js';

const WINDOW_MS = 60_000;
const MAX_LIMITER_KEYS = 4_096;
const VISITOR_READS_PER_MINUTE = 240;

export function createLiveRequestLimiter(limit: number, now: () => number) {
  const buckets = new Map<string, number>();
  let window = -1;
  return (key: string): boolean => {
    const currentWindow = Math.floor(now() / WINDOW_MS);
    if (currentWindow !== window) {
      window = currentWindow;
      buckets.clear();
    }
    const count = buckets.get(key);
    if (count === undefined && buckets.size >= MAX_LIMITER_KEYS) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
    if ((count ?? 0) >= limit) return false;
    buckets.set(key, (count ?? 0) + 1);
    return true;
  };
}

export function liveVisitorBucket(request: FastifyRequest): string {
  const { ip } = request;
  const peer = request.raw.socket.remoteAddress;
  const address = ipaddr.process(ipaddr.isValid(ip) ? ip : (peer ?? '0.0.0.0'));
  if (address instanceof ipaddr.IPv6) return address.toByteArray().slice(0, 8).join('.');
  return address.toString();
}

/** Returns no bucket behind an undeclared proxy, where every visitor has the proxy's address. */
export function distinctLiveVisitor(request: FastifyRequest): string | undefined {
  // Fastify sets request.ips only when trustProxy is configured.
  const undeclaredProxy =
    request.ips === undefined &&
    (request.headers['x-forwarded-for'] ?? request.headers.forwarded) !== undefined;
  return undeclaredProxy ? undefined : liveVisitorBucket(request);
}

export function rejectLiveRateLimit(reply: FastifyReply, message: string, retryAfter = 60) {
  return reply
    .code(429)
    .header('Retry-After', String(retryAfter))
    .send({
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message,
        retryable: true,
        requestId: reply.request.id,
      },
    });
}

const readLimiters = new WeakMap<FastifyInstance, ReturnType<typeof createLiveRequestLimiter>>();

export function liveVisitorReadLimiter(app: FastifyInstance, clock: () => Date) {
  const allow =
    readLimiters.get(app) ??
    createLiveRequestLimiter(VISITOR_READS_PER_MINUTE, () => clock().getTime());
  readLimiters.set(app, allow);
  return (request: FastifyRequest, reply: FastifyReply) => {
    if (allow(liveVisitorBucket(request))) return true;
    rejectLiveRateLimit(reply, 'Too many live read requests.');
    return false;
  };
}
