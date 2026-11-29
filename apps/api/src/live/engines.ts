import {
  type LiveTicketEngine,
  type LiveTicketProof,
  LiveTicketProofSchema,
} from '@shelf/contracts';
import type { LiveTicketClaims } from '@shelf/core';
import { Value } from 'typebox/value';
import type { RawData, WebSocket } from 'ws';

export interface LiveFirstMessage {
  data: RawData;
  binary: boolean;
}

export type LiveEngineHandler = (
  socket: WebSocket,
  claims: LiveTicketClaims,
  signal: AbortSignal,
  firstMessage: LiveFirstMessage,
) => void | Promise<void>;

export type LiveTicketDecoder = (firstMessage: LiveFirstMessage) => LiveTicketProof | undefined;

export interface LiveEngine {
  register(engine: LiveTicketEngine, handler: LiveEngineHandler, decode?: LiveTicketDecoder): void;
  open(
    firstMessage: LiveFirstMessage,
  ): { proof: LiveTicketProof; handler: LiveEngineHandler } | undefined;
}

export function createLiveEngineRegistry(): LiveEngine {
  const engines = new Map<
    LiveTicketEngine,
    { handler: LiveEngineHandler; decode?: LiveTicketDecoder }
  >();
  return {
    register(engine, handler, decode) {
      if (engines.has(engine)) throw new Error('Live engine is already registered.');
      engines.set(engine, { handler, ...(decode === undefined ? {} : { decode }) });
    },
    open(firstMessage) {
      if (!firstMessage.binary) {
        try {
          const proof: unknown = JSON.parse(firstMessage.data.toString());
          if (Value.Check(LiveTicketProofSchema, proof)) {
            const entry = engines.get(proof.engine);
            if (entry !== undefined && entry.decode === undefined)
              return { proof, handler: entry.handler };
          }
        } catch {
          // An engine can supply its native authentication frame decoder.
        }
      }
      for (const [engine, entry] of engines) {
        const proof = entry.decode?.(firstMessage);
        if (proof?.engine === engine && Value.Check(LiveTicketProofSchema, proof)) {
          return { proof, handler: entry.handler };
        }
      }
      return undefined;
    },
  };
}
