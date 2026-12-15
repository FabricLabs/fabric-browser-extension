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
 * On the wire:
 * - every data channel first runs the core channel-bound session handshake
 *   (`P2P_SESSION_OFFER` / `P2P_SESSION_OPEN`, signed by each side's mesh key
 *   and bound to the connection's DTLS fingerprints; `meshKey.ts`). The peer is
 *   its key from then on, and nothing it sent before counts;
 * - when the user opts in, it then sends the default identity's
 *   `P2P_PEER_ALIAS` frame, unchanged from the contract;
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
import { meshSigningKey, type MeshKeyMaterial } from './meshKey';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../utils/loadFabricPassport');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const channelCore = require('../utils/loadFabricChannelSession');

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
  /** The peer's x-only public key, proven by its signed session handshake: its id. */
  pubkey: string;
  /** The id the signaling Hub knows the channel by (not trusted). */
  channel: string;
  connectedAt: number;
  /** Nickname from the peer's verified `P2P_PEER_ALIAS` frame. */
  alias: { name: string; author: string; at: number } | null;
}

export interface PassportMeshPeerStatus {
  transport: 'webrtc';
  /** This Passport's mesh key (x-only), or null while locked. */
  meshKey: string | null;
  contract: { id: string; clock: number; digest: string; identity: string } | null;
  sharingAlias: string | null;
  /** Peers whose handshake checked out, by public key. */
  peers: MeshPeerRecord[];
  /** Channels still in the handshake. */
  pending: number;
}

export type MeshPeerReceive =
  /** A handshake frame: send `send`; `established` is the peer's pubkey once both sides checked out. */
  | { kind: 'handshake'; send: Uint8Array[]; established: string | null }
  /** The handshake failed: close the channel. */
  | { kind: 'refused'; reason: string }
  | { kind: 'alias'; pubkey: string; name: string; author: string }
  /** Any other frame from an established peer: the caller may pass it on. */
  | { kind: 'frame'; pubkey: string }
  | { kind: 'ignored'; reason: string };

/** What a channel needs to run the handshake. */
export interface MeshChannelBinding {
  /** DTLS fingerprint of this side (from the local SDP). */
  localFingerprint: string;
  /** DTLS fingerprint of the peer (from the remote SDP). */
  remoteFingerprint: string;
}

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

interface ChannelState {
  session: any;
  openedAt: number;
  pubkey: string | null;
}

function toBytes (frames: unknown[]): Uint8Array[] {
  return frames.map((f) => new Uint8Array(f as Uint8Array));
}

/** The 64-hex id a signaling Hub lists, when it is a key; other ids (`fabric-bridge-…`) are names. */
function claimedKey (channel: string): string | null {
  return /^[0-9a-f]{64}$/.test(channel) ? channel : null;
}

/**
 * Passport's side of the WebRTC mesh. Each data channel runs the core
 * channel-bound session handshake (`@fabric/core` `functions/channelSession`)
 * before anything else counts: the peer is then known by the key that signed
 * it. Frames from a channel whose handshake has not finished are dropped.
 */
export class PassportMeshPeer {
  private summary: LocalContractSummary | null = null;
  private meshKey: MeshKeyMaterial | null = null;
  private signingKey: any = null;
  private readonly channels = new Map<string, ChannelState>();
  private readonly peers = new Map<string, MeshPeerRecord>();
  private readonly now: () => number;

  constructor (options: { now?: () => number } = {}) {
    this.now = options.now || (() => Date.now());
  }

  /** Sets (or clears, on lock) the mesh key. Clearing drops every channel. */
  setMeshKey (material: MeshKeyMaterial | null): void {
    if (material && this.meshKey && material.privateKeyHex === this.meshKey.privateKeyHex) return;
    this.meshKey = material;
    this.signingKey = material ? meshSigningKey(material) : null;
    this.channels.clear();
    this.peers.clear();
  }

  /** This Passport's peer id on the mesh (x-only mesh pubkey), or null while locked. */
  get id (): string | null {
    return this.meshKey ? this.meshKey.id : null;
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

  private greeting (): Uint8Array[] {
    const frame = this.sharedFrame();
    const bytes = frame ? frameBytes(frame) : null;
    return bytes ? [bytes] : [];
  }

  /**
   * A data channel opened. Returns this side's signed `P2P_SESSION_OFFER`,
   * or nothing when there is no mesh key (locked) or no binding.
   */
  open (channel: string, binding: MeshChannelBinding | null): Uint8Array[] {
    if (!this.signingKey || !binding || !channelCore.channelSession) return [];
    let session;
    try {
      session = new channelCore.channelSession.ChannelSession({
        key: this.signingKey,
        localFingerprint: binding.localFingerprint,
        remoteFingerprint: binding.remoteFingerprint,
        now: this.now
      });
    } catch (_) {
      return [];
    }
    this.closeChannel(channel);
    this.channels.set(channel, { session, openedAt: this.now(), pubkey: null });
    return [new Uint8Array(session.start())];
  }

  /** A channel closed (or was dropped). */
  closeChannel (channel: string): void {
    const state = this.channels.get(channel);
    this.channels.delete(channel);
    if (state && state.pubkey) {
      const record = this.peers.get(state.pubkey);
      if (record && record.channel === channel) this.peers.delete(state.pubkey);
    }
  }

  /** The established peer on a channel, by public key, or null. */
  peerOn (channel: string): string | null {
    const state = this.channels.get(channel);
    return state && state.pubkey ? state.pubkey : null;
  }

  /** A binary frame from a channel. */
  receive (channel: string, data: Uint8Array): MeshPeerReceive {
    const state = this.channels.get(channel);
    if (!state) return { kind: 'ignored', reason: 'no session on this channel' };
    const bytes = Buffer.from(data);
    const isHandshake = channelCore.channelSession.isSessionFrame(bytes);

    if (!state.pubkey) {
      if (!isHandshake) return { kind: 'ignored', reason: 'handshake not finished' };
      const step = state.session.receive(bytes);
      if (step.error) {
        this.closeChannel(channel);
        return { kind: 'refused', reason: step.error };
      }
      const send = toBytes(step.send);
      if (!step.established) return { kind: 'handshake', send, established: null };
      const pubkey = String(state.session.remoteId);
      const claimed = claimedKey(channel);
      if (claimed && claimed !== pubkey) {
        this.closeChannel(channel);
        return { kind: 'refused', reason: 'peer signed with another key than the one it registered' };
      }
      const existing = this.peers.get(pubkey);
      if (existing && existing.channel !== channel) {
        this.closeChannel(channel);
        return { kind: 'refused', reason: 'already connected to this peer' };
      }
      state.pubkey = pubkey;
      if (this.peers.size >= MAX_MESH_PEER_RECORDS) {
        const oldest = this.peers.keys().next().value;
        if (oldest !== undefined) this.peers.delete(oldest);
      }
      this.peers.set(pubkey, {
        pubkey, channel, connectedAt: this.now(), alias: null
      });
      return { kind: 'handshake', send: send.concat(this.greeting()), established: pubkey };
    }

    if (isHandshake) {
      // A late `P2P_SESSION_OPEN` that crossed ours is still checked; anything else is refused.
      const step = state.session.receive(bytes);
      if (step.error) {
        this.closeChannel(channel);
        return { kind: 'refused', reason: step.error };
      }
      return { kind: 'handshake', send: toBytes(step.send), established: null };
    }

    const record = this.peers.get(state.pubkey);
    if (!record) return { kind: 'ignored', reason: 'unknown peer' };
    let inspected;
    try {
      inspected = inspectFabricFrame(bytes);
    } catch (_) {
      return { kind: 'ignored', reason: 'unreadable frame' };
    }
    if (!inspected.ok) return { kind: 'ignored', reason: inspected.error };
    if (!isAliasFrame(inspected.opcode)) return { kind: 'frame', pubkey: record.pubkey };
    if (!inspected.verified || !inspected.author) return { kind: 'ignored', reason: 'alias frame does not verify' };
    let name: string;
    try {
      name = normalizeAlias(inspected.bodyText);
    } catch (err: unknown) {
      return { kind: 'ignored', reason: err instanceof Error ? err.message : 'bad nickname' };
    }
    if (name !== inspected.bodyText) return { kind: 'ignored', reason: 'nickname is not trimmed' };
    record.alias = { name, author: inspected.author, at: this.now() };
    return {
      kind: 'alias', pubkey: record.pubkey, name, author: inspected.author
    };
  }

  status (): PassportMeshPeerStatus {
    const s = this.summary;
    let pending = 0;
    for (const [, state] of this.channels) if (!state.pubkey) pending += 1;
    return {
      transport: 'webrtc',
      meshKey: this.id,
      contract: s ? {
        id: s.contract, clock: s.clock, digest: s.digest, identity: s.identity
      } : null,
      sharingAlias: s && s.shareAlias && s.alias ? s.alias.name : null,
      peers: Array.from(this.peers.values()).map((p) => ({ ...p, alias: p.alias ? { ...p.alias } : null })),
      pending
    };
  }
}
