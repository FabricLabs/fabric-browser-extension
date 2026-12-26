'use strict';

/**
 * Peers: everything Passport has linked an identity to, as one list with one
 * public key per peer.
 *
 * Passport keeps several records about who it has dealt with:
 * - sites it signed in to (`signedInSites`);
 * - peers it signed in to by key, and their open sessions (`peerTrust`,
 *   the background's peer sessions);
 * - Fabric nodes it registered with through **Connect & register** (below);
 * - trusted Hubs (`fabricHubAllowlist`) and the Fabric Relay (settings);
 * - linked signers (delegation).
 *
 * {@link buildPeerBook} folds them into {@link PeerEntry} rows keyed by the
 * peer's x-only public key. A site whose sign-in challenge was signed gets
 * that key, so `hub.fabric.pub` signed in by the web and by peer session is
 * one peer. A site that never presented a key (the legacy web) is listed by
 * origin, as `web:<origin>`, and marked unverified; it joins its key's row
 * once it signs a challenge.
 *
 * Each row also says which of the user's own keys the peer has seen. Ideally
 * that is one key per peer: a peer that saw several can link them.
 *
 * Pure apart from the storage helpers at the bottom.
 */

import { privateGet, privateSet } from './privateStore';
import { openRecord, recordMacKey, sealRecord } from './recordSeal';

export type PeerLinkKind = 'site' | 'peer' | 'relay' | 'hub' | 'signer' | 'mesh';

/** Which of the user's identities a peer saw. */
export type PresentedIdentity = {
  account: number;
  network: string;
  /** `main`: the account identity; `pairwise`: one made for that peer; `linked`: a linked signer answered. */
  identity: 'main' | 'pairwise' | 'linked';
  /** Compressed or x-only pubkey the peer saw, when known. */
  pubkey: string | null;
};

export type PeerLink = {
  kind: PeerLinkKind;
  /** Page or Hub origin (or `*.suffix` for a trusted-Hub pattern), if any. */
  origin: string | null;
  first: number | null;
  last: number | null;
  as: PresentedIdentity | null;
};

export type PeerSessionSummary = {
  sessionId: string;
  origin: string;
  peer: string;
  transport: 'ws' | 'http';
  base: string;
  identity: string;
  network: string | null;
  disclosed: string[];
  issuedAt: number;
  expiresAt: number;
};

export type PeerEntry = {
  /** x-only key, or `web:<origin>` for a peer that never presented one. */
  id: string;
  /** x-only pubkey, or null for the legacy web. */
  key: string | null;
  name: string | null;
  kinds: PeerLinkKind[];
  origins: string[];
  links: PeerLink[];
  sessions: PeerSessionSummary[];
  /** Distinct identity keys of ours (x-only) this peer has seen. */
  presented: string[];
  trustedHub: boolean;
  builtInHub: boolean;
  relay: boolean;
  signer: { name: string; scopes: string[] } | null;
  /** Connected now over the WebRTC mesh, its key proven by the signed session handshake. */
  mesh: { connectedAt: number; alias: string | null } | null;
  first: number | null;
  last: number | null;
};

/** A peer connected over the WebRTC mesh (from the mesh status). */
export type MeshPeerInput = {
  /** x-only key the peer signed its session handshake with. */
  pubkey: string;
  connectedAt: number;
  alias: string | null;
};

/** What Passport recorded about a site sign-in. Older records have only the first three fields. */
export type SiteSignInRecord = {
  first: number;
  last: number;
  identity: 'main' | 'pairwise' | 'linked';
  /** x-only key that signed the site's challenge, or null when it was unsigned. */
  key?: string | null;
  account?: number;
  network?: string;
  pubkey?: string | null;
};

export type PeerSignInRecord = {
  first: number;
  last: number;
  name: string | null;
  origins: string[];
  as?: PresentedIdentity | null;
};

/** A Fabric node Passport registered with (Connect & register). */
export type NodeRegistration = {
  /** The node's key from its status, x-only, when it gave one. */
  key: string | null;
  first: number;
  last: number;
  as: PresentedIdentity;
};

export type PeerBookInput = {
  sites?: Record<string, SiteSignInRecord>;
  peers?: Record<string, PeerSignInRecord>;
  sessions?: PeerSessionSummary[];
  /** Trusted Hubs the user added (origins or `*.suffix`). */
  hubs?: string[];
  /** Built-in trusted Hubs. */
  builtInHubs?: readonly string[];
  /** Origin of the Fabric Relay. */
  relay?: string | null;
  registrations?: Record<string, NodeRegistration>;
  signers?: Array<{ pubkey: string; name: string; scopes: string[] }>;
  mesh?: MeshPeerInput[];
};

/** A pubkey as x-only hex (from 64-hex x-only or 66-hex compressed), or null. */
export function peerKey (value: unknown): string | null {
  const v = String(value ?? '').trim().toLowerCase().replace(/^0x/, '');
  if (/^[0-9a-f]{64}$/.test(v)) return v;
  if (/^0[23][0-9a-f]{64}$/.test(v)) return v.slice(2);
  return null;
}

/** The row id for a peer: its x-only key, or `web:<origin>` without one. */
export function peerId (key: unknown, origin: string | null): string {
  return peerKey(key) || `web:${origin || 'unknown'}`;
}

function originOf (value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return value;
  }
}

function minTime (a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return Math.min(a, b);
}

function maxTime (a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return Math.max(a, b);
}

function cleanAs (as: unknown): PresentedIdentity | null {
  const a = as as Partial<PresentedIdentity> | null;
  if (!a || !Number.isInteger(a.account) || typeof a.network !== 'string') return null;
  const identity = a.identity === 'main' || a.identity === 'pairwise' || a.identity === 'linked' ? a.identity : null;
  if (!identity) return null;
  return {
    account: Number(a.account), network: a.network, identity, pubkey: typeof a.pubkey === 'string' ? a.pubkey : null
  };
}

/** Fold every record into one row per peer, most recently active first. */
export function buildPeerBook (input: PeerBookInput): PeerEntry[] {
  const rows = new Map<string, PeerEntry>();
  const byOrigin = new Map<string, string>();

  const row = (key: string | null, origin: string | null): PeerEntry => {
    const id = peerId(key, origin);
    let entry = rows.get(id);
    if (!entry) {
      entry = {
        id,
        key: peerKey(key),
        name: null,
        kinds: [],
        origins: [],
        links: [],
        sessions: [],
        presented: [],
        trustedHub: false,
        builtInHub: false,
        relay: false,
        signer: null,
        mesh: null,
        first: null,
        last: null
      };
      rows.set(id, entry);
    }
    return entry;
  };

  const addLink = (entry: PeerEntry, link: PeerLink) => {
    entry.links.push(link);
    if (!entry.kinds.includes(link.kind)) entry.kinds.push(link.kind);
    if (link.origin && !entry.origins.includes(link.origin)) entry.origins.push(link.origin);
    if (link.origin && entry.key) byOrigin.set(link.origin, entry.id);
    const mine = link.as ? peerKey(link.as.pubkey) : null;
    if (mine && !entry.presented.includes(mine)) entry.presented.push(mine);
    entry.first = minTime(entry.first, link.first);
    entry.last = maxTime(entry.last, link.last);
  };

  // Keyed records first, so keyless ones can join a key by origin.
  for (const [raw, record] of Object.entries(input.peers || {})) {
    if (!record || !peerKey(raw)) continue;
    const entry = row(raw, null);
    if (record.name && !entry.name) entry.name = record.name;
    const origins = Array.isArray(record.origins) && record.origins.length ? record.origins : [null];
    for (const origin of origins) {
      addLink(entry, {
        kind: 'peer', origin, first: record.first, last: record.last, as: cleanAs(record.as)
      });
    }
  }
  for (const signer of input.signers || []) {
    if (!peerKey(signer.pubkey)) continue;
    const entry = row(signer.pubkey, null);
    entry.signer = { name: signer.name, scopes: signer.scopes.slice() };
    if (!entry.name) entry.name = signer.name;
    if (!entry.kinds.includes('signer')) entry.kinds.push('signer');
  }
  for (const peer of input.mesh || []) {
    if (!peerKey(peer.pubkey)) continue;
    const entry = row(peer.pubkey, null);
    entry.mesh = { connectedAt: peer.connectedAt, alias: peer.alias || null };
    if (!entry.kinds.includes('mesh')) entry.kinds.push('mesh');
    if (!entry.name && peer.alias) entry.name = peer.alias;
    entry.last = maxTime(entry.last, peer.connectedAt);
  }
  for (const [origin, record] of Object.entries(input.sites || {})) {
    if (!record || !peerKey(record.key)) continue;
    const entry = row(record.key || null, origin);
    addLink(entry, {
      kind: 'site', origin, first: record.first, last: record.last, as: siteAs(record)
    });
  }
  for (const [origin, record] of Object.entries(input.registrations || {})) {
    if (!record || !peerKey(record.key)) continue;
    addLink(row(record.key, origin), {
      kind: 'relay', origin, first: record.first, last: record.last, as: cleanAs(record.as)
    });
  }
  for (const session of input.sessions || []) {
    if (!peerKey(session.peer)) continue;
    const entry = row(session.peer, null);
    entry.sessions.push(session);
    if (session.origin && !entry.origins.includes(session.origin)) entry.origins.push(session.origin);
    const mine = peerKey(session.identity);
    if (mine && !entry.presented.includes(mine)) entry.presented.push(mine);
    entry.last = maxTime(entry.last, session.issuedAt);
  }

  // Keyless: join the row that has this origin, else stand alone.
  const keyless = (origin: string) => rows.get(byOrigin.get(origin) || '') || row(null, origin);
  for (const [origin, record] of Object.entries(input.sites || {})) {
    if (!record || peerKey(record.key)) continue;
    addLink(keyless(origin), {
      kind: 'site', origin, first: record.first, last: record.last, as: siteAs(record)
    });
  }
  for (const [origin, record] of Object.entries(input.registrations || {})) {
    if (!record || peerKey(record.key)) continue;
    addLink(keyless(origin), {
      kind: 'relay', origin, first: record.first, last: record.last, as: cleanAs(record.as)
    });
  }
  const hub = (raw: string, builtIn: boolean) => {
    const origin = raw.startsWith('*.') ? raw : originOf(raw);
    const entry = keyless(origin);
    entry.trustedHub = true;
    if (builtIn) entry.builtInHub = true;
    if (!entry.kinds.includes('hub')) entry.kinds.push('hub');
    if (!entry.origins.includes(origin)) entry.origins.push(origin);
  };
  for (const raw of input.builtInHubs || []) hub(raw, true);
  for (const raw of input.hubs || []) hub(raw, false);
  if (input.relay) {
    const origin = originOf(input.relay);
    const entry = keyless(origin);
    entry.relay = true;
    if (!entry.origins.includes(origin)) entry.origins.push(origin);
  }

  for (const entry of rows.values()) {
    entry.links.sort((a, b) => (b.last || 0) - (a.last || 0));
  }
  return [...rows.values()].sort((a, b) => (b.sessions.length || b.mesh ? 1 : 0) - (a.sessions.length || a.mesh ? 1 : 0) ||
    (b.relay ? 1 : 0) - (a.relay ? 1 : 0) ||
    (b.last || 0) - (a.last || 0) ||
    a.id.localeCompare(b.id));
}

function siteAs (record: SiteSignInRecord): PresentedIdentity | null {
  if (!Number.isInteger(record.account) || typeof record.network !== 'string') return null;
  return {
    account: Number(record.account), network: record.network, identity: record.identity, pubkey: record.pubkey || null
  };
}

/** What a peer can tie together, in one sentence, or null when it saw at most one key. */
export function presentedWarning (entry: PeerEntry): string | null {
  if (entry.presented.length <= 1) return null;
  return `This peer has seen ${entry.presented.length} of your keys and can tell they belong together.`;
}

/** Origins of the sign-in records a row came from (to forget). */
export function siteOriginsOf (entry: PeerEntry): string[] {
  return [...new Set(entry.links.filter((l) => l.kind === 'site' && l.origin).map((l) => String(l.origin)))];
}

export function registrationOriginsOf (entry: PeerEntry): string[] {
  return [...new Set(entry.links.filter((l) => l.kind === 'relay' && l.origin).map((l) => String(l.origin)))];
}

/** Pure: `record` without the entries named in `keys`. */
export function withoutKeys<T> (record: Record<string, T>, keys: string[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) if (!keys.includes(k)) out[k] = v;
  return out;
}

export const NODE_REGISTRATIONS_KEY = 'fabric.passport.registrations';
const REGISTRATIONS_RECORD = 'node-registrations';
const MAX_REGISTRATIONS = 64;

export async function readRegistrations (master: string): Promise<Record<string, NodeRegistration>> {
  if (!master || typeof chrome === 'undefined') return {};
  const data = await openRecord<Record<string, NodeRegistration>>(await recordMacKey(master), REGISTRATIONS_RECORD, await privateGet(NODE_REGISTRATIONS_KEY));
  return data && typeof data === 'object' ? data : {};
}

async function writeRegistrations (master: string, value: Record<string, NodeRegistration>): Promise<void> {
  const kept = Object.entries(value).sort((a, b) => b[1].last - a[1].last).slice(0, MAX_REGISTRATIONS);
  await privateSet(NODE_REGISTRATIONS_KEY, await sealRecord(await recordMacKey(master), REGISTRATIONS_RECORD, Object.fromEntries(kept)));
}

export async function rememberRegistration (master: string, origin: string, key: string | null, as: PresentedIdentity, now: number = Date.now()): Promise<void> {
  if (!master || typeof chrome === 'undefined') return;
  const all = await readRegistrations(master);
  const prev = all[origin];
  all[origin] = {
    key: peerKey(key), first: prev ? prev.first : now, last: now, as
  };
  await writeRegistrations(master, all);
}

export async function forgetRegistrations (master: string, origins: string[]): Promise<void> {
  if (!master || typeof chrome === 'undefined' || !origins.length) return;
  await writeRegistrations(master, withoutKeys(await readRegistrations(master), origins));
}
