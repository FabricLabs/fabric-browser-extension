'use strict';

/**
 * Create Message / Import Message: one signed AMP frame passed by copy and
 * paste as a `fabric:` string (base64url), the same form GoonCitizen shares
 * and imports (`Message.encodeFabricUri` / `decodeFabricUri`).
 *
 * A created message is a `ChatMessage` whose JSON body carries the text in
 * `object.content` (Hub classic chat shape), signed (BIP340) by the account's
 * Fabric identity key.
 *
 * Reading verifies the frame itself instead of trusting a flag, so a failed
 * check can be shown rather than only refused:
 * - format: magic and body length against the header;
 * - body hash: double SHA-256 of the body against the header `hash`;
 * - signature: BIP340 over the `Fabric/Message` tagged hash of the header
 *   (signature zeroed) and body, against the header `author`;
 * - signer (optional): the author is the pubkey the reader expected, the
 *   Fabric counterpart of the address in a Bitcoin signed message check.
 */

import { createHash } from 'crypto';
import * as ecc from 'tiny-secp256k1';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('./loadFabricPassport');

/** Longest text Create Message signs (the frame cap is far above this). */
export const FABRIC_PASTE_MAX_TEXT = 16 * 1024;

/** AMP header layout (`@fabric/core` `HEADER_OFFSETS`, `HEADER_SIZE`). */
const AMP = {
  magic: [0, 4],
  version: [4, 8],
  parent: [8, 40],
  author: [40, 72],
  type: [72, 76],
  size: [76, 80],
  hash: [80, 112],
  preimage: [112, 144],
  signature: [144, 208],
  headerSize: 208,
  magicValue: 0xC0D3F33D
} as const;

const ZERO32 = Buffer.alloc(32);
const ZERO64 = Buffer.alloc(64);

export type FabricCheckId = 'format' | 'hash' | 'signature' | 'signer';

export interface FabricMessageCheck {
  id: FabricCheckId;
  label: string;
  /** `null` when the check does not apply (no signer expected, unsigned frame). */
  ok: boolean | null;
  detail: string;
}

export interface InspectedFabricMessage {
  ok: true;
  type: string;
  opcode: number;
  version: number;
  signed: boolean;
  /** Author pubkey (x-only hex) when signed. */
  author: string | null;
  signature: string | null;
  /** Header `hash` (double SHA-256 of the body, hex). */
  hash: string;
  parent: string | null;
  /** Text from a chat-shaped body, when there is one. */
  content: string | null;
  created: string | null;
  /** Parsed JSON body, when the body is JSON. */
  body: unknown;
  bodyText: string;
  bodyLength: number;
  byteLength: number;
  encoding: string;
  /** Canonical `fabric:` (base64url) for these bytes. */
  uri: string;
  checks: FabricMessageCheck[];
  /** Every applicable check passed and the frame is signed. */
  verified: boolean;
}

export type ReadFabricMessage = InspectedFabricMessage | { ok: false; error: string };

export interface CreatedFabricMessage extends InspectedFabricMessage {
  created: string;
}

function sha256 (bytes: Buffer): Buffer {
  return createHash('sha256').update(bytes).digest();
}

function taggedHash (tag: string, data: Buffer): Buffer {
  const t = sha256(Buffer.from(tag, 'utf8'));
  return sha256(Buffer.concat([t, t, data]));
}

const slice = (b: Buffer, r: readonly [number, number]) => b.subarray(r[0], r[1]);

function formatDetail (magicOk: boolean, sizeOk: boolean, size: number, bodyLength: number, frameLength: number): string {
  if (!magicOk) return 'Not a Fabric message (bad magic bytes).';
  if (sizeOk) return `AMP frame, ${frameLength} bytes`;
  return `Header says ${size} body bytes, frame has ${bodyLength}.`;
}

function signerDetail (expected: string | null, match: boolean): string {
  if (!expected) return 'Enter a public key (64 or 66 hex characters).';
  return match ? 'The author is the signer you expected.' : 'The author is not the signer you expected.';
}

/** True when `text` starts like a `fabric:` frame (cheap, no decode). */
export function looksLikeFabricMessage (text: string): boolean {
  return !!(core.fabricUri && core.fabricUri.isFabricUri(String(text || '').trim()));
}

/**
 * A pubkey as x-only hex: accepts 64-hex x-only or 66-hex compressed (02/03).
 * @returns `null` when `value` is neither.
 */
export function xOnlyPubkey (value: string): string | null {
  const v = String(value || '').trim().toLowerCase().replace(/^0x/, '');
  if (/^[0-9a-f]{64}$/.test(v)) return v;
  if (/^0[23][0-9a-f]{64}$/.test(v)) return v.slice(2);
  return null;
}

function chatFields (body: unknown): { content: string | null; created: string | null } {
  if (!body || typeof body !== 'object') return { content: null, created: null };
  const b = body as Record<string, any>;
  const object = b.object && typeof b.object === 'object' ? b.object : null;
  const pick = (v: unknown) => (typeof v === 'string' ? v : null);
  const content = pick(object && object.content) ?? pick(b.content) ?? pick(b.body) ?? pick(object && object.body) ?? pick(b.text);
  const created = pick(object && object.created) ?? pick(b.created);
  return { content, created };
}

/** Run every check on raw frame bytes. */
export function inspectFabricFrame (
  frame: Buffer,
  options: { expectedSigner?: string; encoding?: string } = {}
): ReadFabricMessage {
  const buffer = Buffer.from(frame);
  if (buffer.length < AMP.headerSize) return { ok: false, error: 'Too short to be a Fabric message.' };
  const checks: FabricMessageCheck[] = [];

  const magicOk = buffer.readUInt32BE(AMP.magic[0]) === AMP.magicValue;
  const size = buffer.readUInt32BE(AMP.size[0]);
  const body = buffer.subarray(AMP.headerSize);
  const sizeOk = body.length === size;
  checks.push({
    id: 'format',
    label: 'Format',
    ok: magicOk && sizeOk,
    detail: formatDetail(magicOk, sizeOk, size, body.length, buffer.length)
  });

  const claimedHash = slice(buffer, AMP.hash);
  const computedHash = sha256(sha256(body));
  const hashOk = computedHash.equals(claimedHash);
  checks.push({
    id: 'hash',
    label: 'Body hash',
    ok: hashOk,
    detail: hashOk ? 'Matches the body (double SHA-256).' : 'Does not match the body: the message was changed.'
  });

  const authorBytes = slice(buffer, AMP.author);
  const signatureBytes = slice(buffer, AMP.signature);
  const signed = !authorBytes.equals(ZERO32);
  let sigOk: boolean | null = null;
  let sigDetail: string;
  if (!signed) {
    sigOk = signatureBytes.equals(ZERO64) ? null : false;
    sigDetail = sigOk === false ? 'Carries a signature but no author.' : 'Not signed: anyone could have written it.';
  } else {
    const preimage = Buffer.concat([buffer.subarray(AMP.magic[0], AMP.signature[0]), ZERO64, body]);
    const digest = taggedHash('Fabric/Message', preimage);
    try {
      sigOk = ecc.verifySchnorr(digest, authorBytes, signatureBytes);
    } catch (_) {
      sigOk = false;
    }
    sigDetail = sigOk ? 'Valid BIP340 Schnorr signature by the author.' : 'Invalid: the author did not sign this message.';
  }
  checks.push({
    id: 'signature', label: 'Signature', ok: sigOk, detail: sigDetail
  });

  const author = signed ? authorBytes.toString('hex') : null;
  const expectedRaw = String(options.expectedSigner || '').trim();
  if (expectedRaw) {
    const expected = xOnlyPubkey(expectedRaw);
    const match = !!(expected && author && expected === author);
    checks.push({
      id: 'signer',
      label: 'Expected signer',
      ok: match,
      detail: signerDetail(expected, match)
    });
  }

  const opcode = buffer.readUInt32BE(AMP.type[0]);
  const wireName = core.Message ? core.Message.canonicalTypeName(opcode) : null;
  // PascalCase names read better (ChatMessage); legacy aliases (P2P_…) do not.
  const friendly = wireName && typeof core.Message.friendlyTypeFromWire === 'function'
    ? core.Message.friendlyTypeFromWire(wireName)
    : null;
  const typeName = friendly && !friendly.includes('_') ? friendly : wireName;
  const bodyText = body.toString('utf8');
  let parsed: unknown = null;
  try { parsed = JSON.parse(bodyText); } catch (_) { parsed = null; }
  // Typed-field bodies (CONTRACT_MESSAGE, CONTRACT_PUBLISH, …) read back as their JSON shape.
  if (parsed == null && core.Message && typeof core.Message.tryParseLegacyBody === 'function') {
    try {
      const legacy = core.Message.tryParseLegacyBody(core.Message.fromBuffer(Buffer.from(buffer)));
      if (legacy && legacy.ok && legacy.value && typeof legacy.value === 'object') parsed = legacy.value;
    } catch (_) { parsed = null; }
  }
  const { content, created } = chatFields(parsed);
  const parent = slice(buffer, AMP.parent);

  const verified = signed && checks.every((c) => c.ok !== false) && sigOk === true;
  return {
    ok: true,
    type: typeName ? String(typeName) : `Unknown (${opcode})`,
    opcode,
    version: buffer.readUInt32BE(AMP.version[0]),
    signed,
    author,
    signature: signed ? signatureBytes.toString('hex') : null,
    hash: claimedHash.toString('hex'),
    parent: parent.equals(ZERO32) ? null : parent.toString('hex'),
    content,
    created,
    body: parsed,
    bodyText,
    bodyLength: body.length,
    byteLength: buffer.length,
    encoding: options.encoding || 'base64url',
    uri: core.fabricUri ? core.fabricUri.encodeFabricUri(buffer) : '',
    checks,
    verified
  };
}

/**
 * Decode a pasted `fabric:` string and verify it.
 * @param text The pasted message.
 * @param options.expectedSigner Pubkey the reader expects to have signed it.
 */
export function readFabricMessage (text: string, options: { expectedSigner?: string } = {}): ReadFabricMessage {
  if (!core.fabricUri) return { ok: false, error: 'Fabric messages are not available in this build.' };
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, error: 'Paste a fabric: message.' };
  if (!looksLikeFabricMessage(raw)) return { ok: false, error: 'Paste a fabric: message (it starts with "fabric:").' };
  // Bytes only: the checks below are ours, so a failed one can be shown.
  const parsed = core.fabricUri.parseFabricUriBytes(raw);
  if (!parsed.ok) return { ok: false, error: parsed.error || 'Not a valid Fabric message.' };
  return inspectFabricFrame(parsed.buffer, { expectedSigner: options.expectedSigner, encoding: parsed.encoding });
}

/** The JSON body Create Message signs for `text` at `created`. */
export function fabricMessageBody (text: string, created: string): string {
  return JSON.stringify({ type: 'ChatMessage', object: { content: String(text), created } });
}

/**
 * Sign `text` as a `ChatMessage` with the identity key, encode it, and
 * verify the result like a reader would.
 * @param text Message text.
 * @param privateKeyHex Account identity private key (hex).
 */
export function createFabricMessage (text: string, privateKeyHex: string, now?: number): CreatedFabricMessage {
  if (!core.Message || !core.Key || !core.fabricUri) throw new Error('Fabric messages are not available in this build.');
  const content = String(text == null ? '' : text);
  if (!content.trim()) throw new Error('Enter a message.');
  if (content.length > FABRIC_PASTE_MAX_TEXT) throw new Error(`Messages are limited to ${FABRIC_PASTE_MAX_TEXT} characters.`);
  if (!/^[0-9a-fA-F]{64}$/.test(String(privateKeyHex || ''))) throw new Error('Unlock Passport to create a message.');
  const created = new Date(Number.isFinite(now) ? Number(now) : Date.now()).toISOString();
  const key = new core.Key({ private: privateKeyHex });
  const message = core.Message.fromVector(['ChatMessage', fabricMessageBody(content, created)]);
  message.signWithKey(key);
  const uri: string = core.fabricUri.encodeFabricUri(message);
  const self = xOnlyPubkey(key.public.encodeCompressed('hex')) || '';
  const check = readFabricMessage(uri, { expectedSigner: self });
  if (!check.ok) throw new Error(`Could not create message: ${check.error}`);
  if (!check.verified) throw new Error('Could not create message: it did not verify.');
  return { ...check, created };
}
