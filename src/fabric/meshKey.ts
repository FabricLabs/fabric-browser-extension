'use strict';

/**
 * The key Passport signs its WebRTC mesh sessions with.
 *
 * One per Passport, derived from the master at `m/7777'/7777'/0'/2/0`: chain 2
 * of the first Fabric identity account, which nothing else uses (identities
 * are chain 0, site-only identities chain 0 at an index from the origin). It is
 * stable, so peers recognise this Passport across sessions, and it is not any
 * account's identity, so mesh peers can't tie it to the sites the user signs
 * in to. Its x-only pubkey is Passport's peer id on the mesh.
 */

import { Buffer } from 'buffer';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const channelCore = require('../utils/loadFabricChannelSession');

/** Derivation path of the mesh key. */
export const MESH_KEY_PATH = "m/7777'/7777'/0'/2/0";

export interface MeshKeyMaterial {
  /** 32-byte private key, hex. Kept in memory only (background → offscreen). */
  privateKeyHex: string;
  /** Compressed pubkey, hex. */
  pubkey: string;
  /** x-only pubkey, hex: the peer id. */
  id: string;
}

/** True when this build has the core channel session handshake. */
export function meshHandshakeAvailable (): boolean {
  return !!(channelCore && channelCore.channelSession && channelCore.Key);
}

/** The mesh key of a master xprv. */
export function deriveMeshKey (masterXprv: string): MeshKeyMaterial {
  if (!meshHandshakeAvailable()) throw new Error('This build has no Fabric channel session handshake.');
  const root = new channelCore.Key({ xprv: masterXprv });
  const key = root.derive(MESH_KEY_PATH);
  const raw = key && key.master ? key.master.privateKey : null;
  if (!raw || raw.length !== 32) throw new Error('mesh key has no private key');
  const pubkey = String(key.pubkey).toLowerCase();
  return { privateKeyHex: Buffer.from(raw).toString('hex'), pubkey, id: pubkey.slice(2) };
}

/** A signing core `Key` from mesh key material. */
export function meshSigningKey (material: MeshKeyMaterial): any {
  return new channelCore.Key({ private: material.privateKeyHex });
}

/** Mesh key material as it arrives over extension messaging, or null. */
export function readMeshKeyMaterial (value: unknown): MeshKeyMaterial | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const privateKeyHex = String(v.privateKeyHex || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(privateKeyHex)) return null;
  try {
    const key = new channelCore.Key({ private: privateKeyHex });
    const pubkey = String(key.pubkey).toLowerCase();
    return { privateKeyHex, pubkey, id: pubkey.slice(2) };
  } catch (_) {
    return null;
  }
}
