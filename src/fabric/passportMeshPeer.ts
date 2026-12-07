'use strict';

/**
 * Passport's in-extension Fabric peer. It runs in the offscreen document on
 * the WebRTC mesh (`fabricMeshOffscreen.ts`), which is the only transport it
 * uses for now: signaling goes through the Fabric Relay's WebSocket and
 * frames travel on WebRTC data channels.
 *
 * The peer works for the local Passport contract (`passportContract.ts`). It
 * holds only a summary of it ({@link LocalContractSummary}): the contract id,
 * clock, and digest for status, plus the default identity's signed
 * `P2P_PEER_ALIAS` frame. The contract itself stays in the popup, because its
 * genesis links every account to one master key (`docs/PASSPORT_CONTRACT.md`).
 *
 * On the wire it uses one existing core type, `P2P_PEER_ALIAS`:
 * - when the user opts in, it sends the alias frame to each peer whose data
 *   channel opens, unchanged from the contract;
 * - it records an alias frame from a peer only when the frame verifies and
 *   its body is a valid nickname, bound to the frame's signer.
 */

import { Buffer } from 'buffer';
import {
  DEFAULT_IDENTITY,
  accountRecord,
  normalizeAlias,
  passportDigest,
  type PassportContractChain
} from '../utils/passportContract';
import { inspectFabricFrame } from '../utils/fabricPasteMessage';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../utils/loadFabricPassport');

/** What the popup hands the peer about the local contract. Never the contract itself. */
export interface LocalContractSummary {
  contract: string;
  clock: number;
  digest: string;
  /** Default identity pubkey (compressed hex). */
  identity: string;
  /** The default identity's nickname and its signed `P2P_PEER_ALIAS` frame (`fabric:` string). */
  alias: { name: string; frame: string } | null;
  /** The user opted in to sending `alias.frame` to connected peers. */
  shareAlias: boolean;
}

export interface MeshPeerRecord {
  peerId: string;
  connectedAt: number;
  /** Nickname from the peer's verified `P2P_PEER_ALIAS` frame. */
  alias: { name: string; author: string; at: number } | null;
}

export interface PassportMeshPeerStatus {
  transport: 'webrtc';
  contract: { id: string; clock: number; digest: string; identity: string } | null;
  sharingAlias: string | null;
  peers: MeshPeerRecord[];
}

export type MeshPeerReceive =
  | { kind: 'alias'; peerId: string; name: string; author: string }
  | { kind: 'ignored'; reason: string };

/** Most peers the record keeps (the mesh opens at most a handful). */
export const MAX_MESH_PEER_RECORDS = 32;

/** The summary of `chain` the mesh peer needs. */
export function localContractSummary (chain: PassportContractChain, shareAlias: boolean): LocalContractSummary {
  const account = accountRecord(chain, DEFAULT_IDENTITY);
  return {
    contract: chain.contract,
    clock: Number(chain.state && chain.state.clock) || 0,
    digest: passportDigest(chain),
    identity: chain.identity,
    alias: account && account.alias ? { name: account.alias.name, frame: account.alias.frame } : null,
    shareAlias: !!shareAlias
  };
}

/** A summary as it arrives over extension messaging, or null when malformed. */
export function readLocalContractSummary (value: unknown): LocalContractSummary | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, any>;
  if (typeof v.contract !== 'string' || !v.contract) return null;
  if (typeof v.identity !== 'string' || typeof v.digest !== 'string') return null;
  const alias = v.alias && typeof v.alias === 'object' && typeof v.alias.name === 'string' && typeof v.alias.frame === 'string'
    ? { name: v.alias.name, frame: v.alias.frame }
    : null;
  return {
    contract: v.contract,
    clock: Number.isFinite(Number(v.clock)) ? Number(v.clock) : 0,
    digest: v.digest,
    identity: v.identity,
    alias,
    shareAlias: v.shareAlias === true
  };
}

function frameBytes (uri: string): Uint8Array | null {
  try {
    const parsed = core.fabricUri.parseFabricUriBytes(String(uri || '').trim());
    return parsed && parsed.ok ? new Uint8Array(parsed.buffer) : null;
  } catch (_) {
    return null;
  }
}

function isAliasFrame (opcode: number): boolean {
  try {
    return /P2P_PEER_ALIAS$/.test(String(core.Message.canonicalTypeName(opcode) || ''));
  } catch (_) {
    return false;
  }
}

export class PassportMeshPeer {
  private summary: LocalContractSummary | null = null;
  private readonly peers = new Map<string, MeshPeerRecord>();
  private readonly now: () => number;

  constructor (options: { now?: () => number } = {}) {
    this.now = options.now || (() => Date.now());
  }

  /**
   * Sets (or clears) the local contract. Returns the frames to send to
   * peers that are already connected: the alias frame when sharing just
   * turned on or the nickname changed.
   */
  setLocalContract (summary: LocalContractSummary | null): Uint8Array[] {
    const before = this.sharedFrame();
    this.summary = summary;
    const after = this.sharedFrame();
    if (!after || after === before) return [];
    const bytes = frameBytes(after);
    return bytes ? [bytes] : [];
  }

  /** The alias frame this peer shares, if the user opted in. */
  private sharedFrame (): string | null {
    const s = this.summary;
    return s && s.shareAlias && s.alias ? s.alias.frame : null;
  }

  /** A peer's data channel opened. Returns the frames to send it. */
  connect (peerId: string): Uint8Array[] {
    if (!this.peers.has(peerId)) {
      if (this.peers.size >= MAX_MESH_PEER_RECORDS) {
        const oldest = this.peers.keys().next().value;
        if (oldest !== undefined) this.peers.delete(oldest);
      }
      this.peers.set(peerId, { peerId, connectedAt: this.now(), alias: null });
    }
    const frame = this.sharedFrame();
    const bytes = frame ? frameBytes(frame) : null;
    return bytes ? [bytes] : [];
  }

  disconnect (peerId: string): void {
    this.peers.delete(peerId);
  }

  /** A binary frame from a connected peer. */
  receive (peerId: string, data: Uint8Array): MeshPeerReceive {
    const record = this.peers.get(peerId);
    if (!record) return { kind: 'ignored', reason: 'unknown peer' };
    let inspected;
    try {
      inspected = inspectFabricFrame(Buffer.from(data));
    } catch (_) {
      return { kind: 'ignored', reason: 'unreadable frame' };
    }
    if (!inspected.ok) return { kind: 'ignored', reason: inspected.error };
    if (!isAliasFrame(inspected.opcode)) return { kind: 'ignored', reason: 'not an alias frame' };
    if (!inspected.verified || !inspected.author) return { kind: 'ignored', reason: 'alias frame does not verify' };
    let name: string;
    try {
      name = normalizeAlias(inspected.bodyText);
    } catch (err: unknown) {
      return { kind: 'ignored', reason: err instanceof Error ? err.message : 'bad nickname' };
    }
    if (name !== inspected.bodyText) return { kind: 'ignored', reason: 'nickname is not trimmed' };
    record.alias = { name, author: inspected.author, at: this.now() };
    return { kind: 'alias', peerId, name, author: inspected.author };
  }

  status (): PassportMeshPeerStatus {
    const s = this.summary;
    return {
      transport: 'webrtc',
      contract: s ? { id: s.contract, clock: s.clock, digest: s.digest, identity: s.identity } : null,
      sharingAlias: s && s.shareAlias && s.alias ? s.alias.name : null,
      peers: Array.from(this.peers.values()).map((p) => ({ ...p, alias: p.alias ? { ...p.alias } : null }))
    };
  }
}
