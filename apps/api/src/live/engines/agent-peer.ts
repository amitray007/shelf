import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

const HEADER = 'x-shelf-agent-peer';
const secret = randomBytes(32).toString('base64url');

/** Identifies the server's own agent connections. The secret never leaves this process. */
export const agentPeerHeaders = { [HEADER]: secret };

export function isAgentPeer(headers: IncomingHttpHeaders): boolean {
  return headers[HEADER] === secret;
}
