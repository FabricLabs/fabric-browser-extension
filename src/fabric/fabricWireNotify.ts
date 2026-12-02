'use strict';

/**
 * Parse Hub WebSocket frames (binary Fabric Message preferred) into
 * notification-worthy payloads. Hub HTTPServer broadcasts AMP `Message.toBuffer()`;
 * legacy plain-JSON string frames remain accepted.
 *
 * Application Resource Contracts arrive as `CONTRACT_MESSAGE` /
 * `P2P_CONTRACT_MESSAGE` (and publishes as `CONTRACT_PUBLISH`); those outer
 * frames are unwrapped to the inner body `type` for Passport notifications.
 */

import { swallowNonFatal } from '../utils/nonFatal';
import {
  BITCOIN_BLOCK,
  CONTRACT_MESSAGE,
  CONTRACT_PUBLISH,
  INVENTORY_RESPONSE,
  P2P_CHAT_MESSAGE,
  P2P_CONTRACT_MESSAGE,
  P2P_CONTRACT_PUBLISH,
  P2P_FILE_SEND,
  tryParseNotifiableMessage
} from './messageTypes';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const Message = require('@fabric/core/types/message');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { MAGIC_BYTES, HEADER_SIZE } = require('@fabric/core/constants');

export type NotifiableFabricResult = {
  messageType: string;
  payload: Record<string, unknown>;
  /**
   * x-only pubkey (hex) whose BIP340 signature over the frame that carried the
   * payload verified (for a relay, the inner frame), or null when that frame
   * was unsigned, failed to verify, or arrived as a JSON string.
   */
  author?: string | null;
};

/**
 * The verified author of a binary frame, or null. Uses core
 * `Message.verifyFrameAuthor` (signature over header + body).
 */
export function verifiedFrameAuthor (buf: Buffer): string | null {
  const verify = Message && typeof Message.verifyFrameAuthor === 'function' ? Message.verifyFrameAuthor : null;
  if (!verify) return null;
  try {
    const out = verify(buf);
    return out && out.ok && typeof out.author === 'string' ? out.author.toLowerCase() : null;
  } catch (err: unknown) {
    swallowNonFatal('fabric-wire-notify-verify', err);
    return null;
  }
}

const MAX_RELAY_DEPTH = 4;

function asBuffer (data: unknown): Buffer | null {
  if (data == null) return null;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return Buffer.from(view.buffer, view.byteOffset, view.byteLength);
  }
  return null;
}

function looksLikeFabricMagic (buf: Buffer): boolean {
  return Buffer.isBuffer(buf) && buf.length >= HEADER_SIZE && buf.readUInt32BE(0) === MAGIC_BYTES;
}

function parseJsonObject (raw: string): Record<string, unknown> | null {
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      return obj as Record<string, unknown>;
    }
  } catch (err: unknown) {
    swallowNonFatal('fabric-wire-notify-json', err);
  }
  return null;
}

function chatTextFromPayload (payload: Record<string, unknown>): string {
  if (typeof payload.text === 'string' && payload.text.trim()) return payload.text.trim();
  if (typeof payload.content === 'string' && payload.content.trim()) return payload.content.trim();
  const object = payload.object;
  if (object && typeof object === 'object' && !Array.isArray(object)) {
    const obj = object as { content?: unknown; body?: unknown };
    if (typeof obj.content === 'string' && obj.content.trim()) return obj.content.trim();
    if (typeof obj.body === 'string' && obj.body.trim()) return obj.body.trim();
  }
  return '';
}

function isChatEnvelope (obj: Record<string, unknown>): boolean {
  if (obj.type === P2P_CHAT_MESSAGE || obj.type === 'CHAT_MESSAGE' || obj.type === 'ChatMessage') {
    return true;
  }
  return !!(obj.actor && obj.object);
}

/**
 * Mesh shoutbox body is raw UTF-8. A JSON `{ actor, object }` envelope is not
 * that contract: older frames still notify, using only the inner text.
 */
function notifyShoutboxBody (body: string): NotifiableFabricResult | null {
  const raw = String(body || '').trim();
  if (!raw) return null;
  const nested = tryParseNotifiableMessage(body);
  if (
    nested &&
    nested.messageType !== P2P_CHAT_MESSAGE &&
    nested.messageType !== 'CHAT_MESSAGE' &&
    nested.messageType !== 'ChatMessage'
  ) {
    return nested;
  }
  if (nested && isChatEnvelope(nested.payload)) {
    const text = chatTextFromPayload(nested.payload);
    if (!text) return null;
    return { messageType: P2P_CHAT_MESSAGE, payload: { content: text, text } };
  }
  if (!raw.startsWith('{') && !raw.startsWith('[')) {
    return { messageType: P2P_CHAT_MESSAGE, payload: { content: raw, text: raw } };
  }
  const chat = parseJsonObject(body);
  if (!chat) {
    return { messageType: P2P_CHAT_MESSAGE, payload: { content: raw, text: raw } };
  }
  if (isChatEnvelope(chat)) {
    const text = chatTextFromPayload(chat);
    if (!text) return null;
    return { messageType: P2P_CHAT_MESSAGE, payload: { content: text, text } };
  }
  return null;
}

function parseContractFrameBody (body: string): NotifiableFabricResult | null {
  const fromJson = tryParseNotifiableMessage(body);
  if (fromJson) return fromJson;
  // Body may already be the inner domain object without an outer type wrapper.
  const obj = parseJsonObject(body);
  if (!obj) return null;
  const wrapped = tryParseNotifiableMessage(JSON.stringify({
    type: CONTRACT_MESSAGE,
    contract: obj.contract || obj.contractId || null,
    object: obj
  }));
  return wrapped;
}

/**
 * Inspect a decoded AMP Message (and nested P2P_RELAY inners) for notify payloads.
 */
export function tryParseNotifiableWireMessage (
  message: { type?: string; body?: string; raw?: { data?: Buffer } },
  depth = 0
): NotifiableFabricResult | null {
  if (!message || depth > MAX_RELAY_DEPTH) return null;
  const type = String(message.type || '');

  if (type === 'P2P_RELAY') {
    // The relay's signature says who forwarded, not who wrote: a payload that
    // is not itself a signed frame has no author.
    const relayed = parseRelayEnvelope(message, depth);
    return relayed && relayed.author === undefined ? { ...relayed, author: null } : relayed;
  }

  return parseDirectWireMessage(message, type);
}

function parseRelayEnvelope (
  message: { type?: string; body?: string; raw?: { data?: Buffer } },
  depth: number
): NotifiableFabricResult | null {
  const rawBody = message.raw && Buffer.isBuffer(message.raw.data) ? message.raw.data : null;
  if (rawBody && looksLikeFabricMagic(rawBody)) {
    // Through parseFabricFrame so the inner frame's own signature is checked.
    return parseFabricFrame(rawBody, depth + 1);
  }
  const envelope = typeof message.body === 'string' ? parseJsonObject(message.body) : null;
  if (!envelope) return null;
  const original = envelope.original;
  const originalType = envelope.originalType != null ? String(envelope.originalType) : '';
  if (originalType === 'fabric-message' && typeof original === 'string') {
    try {
      const innerBuf = Buffer.from(original, 'base64');
      return parseFabricFrame(innerBuf, depth + 1);
    } catch (err: unknown) {
      swallowNonFatal('fabric-wire-notify-relay-b64', err);
      return null;
    }
  }
  if (typeof original === 'string') {
    const chatType = originalType === P2P_CHAT_MESSAGE || originalType === 'CHAT_MESSAGE' || originalType === 'ChatMessage';
    if (chatType || !originalType) {
      const shout = notifyShoutboxBody(original);
      if (shout) return shout;
    }
    const fromJson = tryParseNotifiableMessage(original);
    if (fromJson && fromJson.messageType !== P2P_CHAT_MESSAGE) return fromJson;
    if (
      originalType === CONTRACT_MESSAGE ||
      originalType === P2P_CONTRACT_MESSAGE ||
      originalType === CONTRACT_PUBLISH ||
      originalType === P2P_CONTRACT_PUBLISH
    ) {
      return parseContractFrameBody(original);
    }
  }
  return null;
}

function parseDirectWireMessage (
  message: { type?: string; body?: string; raw?: { data?: Buffer } },
  type: string
): NotifiableFabricResult | null {
  if (
    type === 'GENERIC_MESSAGE' ||
    type === 'GenericMessage' ||
    type === 'P2P_BASE_MESSAGE'
  ) {
    return typeof message.body === 'string' ? tryParseNotifiableMessage(message.body) : null;
  }

  if (
    type === CONTRACT_MESSAGE ||
    type === P2P_CONTRACT_MESSAGE ||
    type === 'ContractMessage' ||
    type === CONTRACT_PUBLISH ||
    type === P2P_CONTRACT_PUBLISH
  ) {
    return typeof message.body === 'string' ? parseContractFrameBody(message.body) : null;
  }

  if (type === 'P2P_CHAT_MESSAGE' || type === 'CHAT_MESSAGE' || type === 'ChatMessage') {
    if (typeof message.body !== 'string') return null;
    return notifyShoutboxBody(message.body);
  }

  if (type === 'P2P_INVENTORY_RESPONSE' || type === INVENTORY_RESPONSE) {
    // Body is `{ kind, items, created }` (no `type` field) — surface it so the
    // page index can fold peer chunk listings (silent: never a notification).
    const obj = typeof message.body === 'string' ? parseJsonObject(message.body) : null;
    if (!obj) return null;
    return { messageType: INVENTORY_RESPONSE, payload: { ...obj, type: INVENTORY_RESPONSE } };
  }

  if (type === 'P2P_FILE_SEND') {
    const obj = typeof message.body === 'string' ? parseJsonObject(message.body) : null;
    return { messageType: P2P_FILE_SEND, payload: obj || { type: P2P_FILE_SEND } };
  }

  if (type === 'BITCOIN_BLOCK' || type === 'BitcoinBlock') {
    const obj = typeof message.body === 'string' ? parseJsonObject(message.body) : null;
    return {
      messageType: BITCOIN_BLOCK,
      payload: obj ? { ...obj, type: BITCOIN_BLOCK } : { type: BITCOIN_BLOCK }
    };
  }

  // Outer type itself may be notification-worthy (rare); try body as JSON first.
  if (typeof message.body === 'string') {
    const fromBody = tryParseNotifiableMessage(message.body);
    if (fromBody) return fromBody;
  }
  return null;
}

/**
 * Parse a WebSocket `message` event payload: binary Fabric Message or legacy JSON string.
 */
export function tryParseNotifiableFabricFrame (data: unknown): NotifiableFabricResult | null {
  return parseFabricFrame(data, 0);
}

function parseFabricFrame (data: unknown, depth: number): NotifiableFabricResult | null {
  if (depth > MAX_RELAY_DEPTH) return null;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (!trimmed) return null;
    // Rare: base64-ish binary misdelivered as string — only try JSON path.
    // Nothing signs a JSON string frame.
    const parsed = tryParseNotifiableMessage(trimmed);
    return parsed ? { ...parsed, author: null } : null;
  }

  const buf = asBuffer(data);
  if (!buf || !looksLikeFabricMagic(buf)) return null;

  try {
    const message = Message.fromBuffer(buf);
    const parsed = tryParseNotifiableWireMessage(message, depth);
    if (!parsed) return null;
    // An inner (relayed) frame already set its own author: keep it, so a relay
    // never vouches for what it carried.
    if (parsed.author !== undefined) return parsed;
    return { ...parsed, author: verifiedFrameAuthor(buf) };
  } catch (err: unknown) {
    swallowNonFatal('fabric-wire-notify-fromBuffer', err);
    return null;
  }
}
