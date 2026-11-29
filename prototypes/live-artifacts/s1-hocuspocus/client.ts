import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { connectPath, type TicketClaims, ticketPath } from './server.ts';

export async function issueTicket(address: string, claims: TicketClaims) {
  const response = await postJson(address + ticketPath, claims);
  if (!response.ok) throw new Error(`Ticket issuance failed (${response.status})`);
  return (await response.json()) as { token: string; expiresIn: number };
}

export function postJson(url: string, body: object) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3_000),
  });
}

export function makeClient(
  address: string,
  documentName: string,
  token: string | (() => Promise<string>),
) {
  const transport = new HocuspocusProviderWebsocket({
    url: address.replace(/^http:/, 'ws:') + connectPath,
    WebSocketPolyfill: WebSocket,
    autoConnect: false,
    delay: 100,
    minDelay: 100,
    maxDelay: 100,
    jitter: false,
  });
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    websocketProvider: transport,
    name: documentName,
    document: doc,
    token,
  });
  const content = doc.getMap('content');
  provider.attach();
  return {
    provider,
    transport,
    content,
    start() {
      return transport.connect();
    },
    destroy() {
      provider.destroy();
      transport.destroy();
      doc.destroy();
    },
  };
}
