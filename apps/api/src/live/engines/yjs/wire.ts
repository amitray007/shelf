import { MessageType } from '@hocuspocus/server';
import { LIVE_YJS_SAVE_ID_TRAILER, type LiveTicketProof } from '@shelf/contracts';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';

import type { LiveFirstMessage } from '../../engines.js';

export function frameBytes({ data }: LiveFirstMessage): Uint8Array {
  return Array.isArray(data) ? Buffer.concat(data) : new Uint8Array(data);
}

export function readFrame(bytes: Uint8Array) {
  const decoder = decoding.createDecoder(bytes);
  const address = decoding.readVarString(decoder);
  const type = decoding.readVarUint(decoder);
  return { address, decoder, type };
}

export function decodeYjsTicket(frame: LiveFirstMessage): LiveTicketProof | undefined {
  if (!frame.binary) return undefined;
  try {
    const bytes = frameBytes(frame);
    if (bytes.byteLength > 1024) return undefined;
    const { address, decoder, type } = readFrame(bytes);
    if (type !== MessageType.Auth || decoding.readVarUint(decoder) !== 0) return undefined;
    const ticket = decoding.readVarString(decoder);
    const [artifactId, sessionId, extra] = address.split('\0');
    if (
      artifactId === undefined ||
      extra !== undefined ||
      (sessionId !== undefined && !/^[\w-]{1,128}$/u.test(sessionId))
    ) {
      return undefined;
    }
    return { artifactId, engine: 'yjs', ticket };
  } catch {
    return undefined;
  }
}

export const YJS_PING = Uint8Array.of(MessageType.Ping);

export function isYjsPong(bytes: Uint8Array): boolean {
  return bytes.byteLength === 1 && bytes[0] === MessageType.Pong;
}

export function isYjsSyncRequest(bytes: Uint8Array): boolean {
  const { decoder, type } = readFrame(bytes);
  return (
    (type === MessageType.Sync || type === MessageType.SyncReply) &&
    decoding.readVarUint(decoder) === messageYjsSyncStep1
  );
}

export const EMPTY_YJS_UPDATE = Uint8Array.of(0, 0);

export function isEmptyYjsUpdate(update: Uint8Array): boolean {
  return update.byteLength === 2 && update[0] === 0 && update[1] === 0;
}

export function readYjsUpdate(bytes: Uint8Array) {
  const { decoder, type } = readFrame(bytes);
  if (type !== MessageType.Sync && type !== MessageType.SyncReply) return undefined;
  const subtype = decoding.readVarUint(decoder);
  if (subtype !== messageYjsSyncStep2 && subtype !== messageYjsUpdate) return undefined;
  const update = decoding.readVarUint8Array(decoder);
  let saveId: number | undefined;
  if (decoding.hasContent(decoder)) {
    if (decoding.readVarUint(decoder) !== LIVE_YJS_SAVE_ID_TRAILER)
      throw new Error('Trailing data in Yjs update.');
    saveId = decoding.readVarUint(decoder);
    if (!Number.isSafeInteger(saveId) || saveId < 1 || decoding.hasContent(decoder))
      throw new Error('Invalid Yjs save ID.');
  }
  return { update, handshake: subtype === messageYjsSyncStep2, saveId };
}

export function writeYjsUpdate(address: string, update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, address);
  encoding.writeVarUint(encoder, MessageType.Sync);
  encoding.writeVarUint(encoder, messageYjsUpdate);
  encoding.writeVarUint8Array(encoder, update);
  return encoding.toUint8Array(encoder);
}
