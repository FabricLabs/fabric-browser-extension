'use strict';

/**
 * Sites and identities over the peer book: the Peers list is one row per
 * public key ({@link buildPeerBook}); these helpers list the web sites under
 * each row, say which of the user's identities each site saw, and filter the
 * rows by identity and by search text.
 *
 * Pure.
 */

import type { PeerEntry, PeerLinkKind } from './peerBook';

/** One loaded identity, as the popup lists them. */
export type LinkedSitesIdentity = {
  account: number;
  network: string;
  name?: string | null;
};

export type LinkedSite = {
  /** Web origin (`https://example.com`). */
  origin: string;
  /** `example.com`, or the origin when it does not parse. */
  host: string;
  /** How an identity reached it: a sign-in, a peer session, or a registration. */
  via: PeerLinkKind[];
  /** Which identity the site saw last: the account's main one, its own, or a linked signer. */
  identity: 'main' | 'pairwise' | 'linked' | null;
  /** `<account>:<network>` of that identity, when recorded. */
  identityId: string | null;
  /** The pubkey the site saw, when recorded. */
  pubkey: string | null;
  first: number | null;
  last: number | null;
  /** Open peer sessions from this origin. */
  sessions: number;
};

/** An entry of the identity filter. */
export type PeerIdentityOption = {
  /** `<account>:<network>`. */
  id: string;
  account: number;
  network: string;
  label: string;
  /** Whether this identity is loaded in Passport now. */
  loaded: boolean;
  /** Rows that saw this identity. */
  count: number;
};

/** Identity filter value for every row. */
export const ALL_IDENTITIES = 'all';
/** Identity filter value for rows linked by sign-ins recorded without the account. */
export const UNATTRIBUTED = 'unattributed';

const SITE_KINDS: PeerLinkKind[] = ['site', 'peer', 'relay'];

export function identityGroupId (account: number, network: string): string {
  return `${account}:${network}`;
}

/** Whether an origin is a web page Passport could open (not a `*.suffix` pattern). */
export function isWebOrigin (origin: string | null | undefined): boolean {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

export function siteHost (origin: string): string {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

function maxTime (a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return Math.max(a, b);
}

function minTime (a: number | null, b: number | null): number | null {
  if (a == null) return b;
  if (b == null) return a;
  return Math.min(a, b);
}

/** The web sites a row's links reached, most recent first. */
export function peerSites (entry: PeerEntry): LinkedSite[] {
  const sites = new Map<string, LinkedSite>();
  // Links are newest first: the first one with an identity says what the site saw last.
  for (const link of entry.links) {
    if (!SITE_KINDS.includes(link.kind) || !isWebOrigin(link.origin)) continue;
    const origin = new URL(String(link.origin)).origin;
    const site: LinkedSite = sites.get(origin) || {
      origin,
      host: siteHost(origin),
      via: [],
      identity: null,
      identityId: null,
      pubkey: null,
      first: null,
      last: null,
      sessions: entry.sessions.filter((s) => s.origin === origin).length
    };
    if (!site.via.includes(link.kind)) site.via.push(link.kind);
    if (link.as && !site.identity) {
      site.identity = link.as.identity;
      site.identityId = identityGroupId(link.as.account, link.as.network);
      site.pubkey = link.as.pubkey;
    }
    site.first = minTime(site.first, link.first);
    site.last = maxTime(site.last, link.last);
    sites.set(origin, site);
  }
  return [...sites.values()].sort((a, b) => (b.sessions ? 1 : 0) - (a.sessions ? 1 : 0) ||
    (b.last || 0) - (a.last || 0) ||
    a.host.localeCompare(b.host));
}

/** `<account>:<network>` ids of the identities a row saw. */
export function peerIdentityIds (entry: PeerEntry): string[] {
  const ids = new Set<string>();
  for (const link of entry.links) if (link.as) ids.add(identityGroupId(link.as.account, link.as.network));
  return [...ids];
}

function unattributed (entry: PeerEntry): boolean {
  return entry.links.some((l) => SITE_KINDS.includes(l.kind) && !l.as);
}

/** The identity filter: every loaded identity (even with no rows), then any other identity a row saw. */
export function identityOptions (book: PeerEntry[], identities: LinkedSitesIdentity[] = []): { options: PeerIdentityOption[]; unattributed: number } {
  const options = new Map<string, PeerIdentityOption>();
  const option = (account: number, network: string): PeerIdentityOption => {
    const id = identityGroupId(account, network);
    let o = options.get(id);
    if (!o) {
      o = {
        id, account, network, label: `Account #${account}`, loaded: false, count: 0
      };
      options.set(id, o);
    }
    return o;
  };
  for (const identity of identities) {
    if (!Number.isInteger(identity.account) || typeof identity.network !== 'string') continue;
    const o = option(identity.account, identity.network);
    o.loaded = true;
    if (identity.name) o.label = identity.name;
  }
  let older = 0;
  for (const entry of book) {
    for (const id of peerIdentityIds(entry)) {
      const [account, network] = [Number(id.split(':')[0]), id.slice(id.indexOf(':') + 1)];
      option(account, network).count += 1;
    }
    if (unattributed(entry)) older += 1;
  }
  return {
    options: [...options.values()].sort((a, b) => (b.loaded ? 1 : 0) - (a.loaded ? 1 : 0) ||
      a.network.localeCompare(b.network) ||
      a.account - b.account),
    unattributed: older
  };
}

/** Rows that saw `identity` (or every row) and match every word of `query`. */
export function filterPeers (book: PeerEntry[], filter: { identity?: string; query?: string } = {}): PeerEntry[] {
  const identity = filter.identity || ALL_IDENTITIES;
  const words = String(filter.query || '').toLowerCase().split(/\s+/).filter(Boolean);
  return book.filter((entry) => {
    if (identity === UNATTRIBUTED) {
      if (!unattributed(entry)) return false;
    } else if (identity !== ALL_IDENTITIES && !peerIdentityIds(entry).includes(identity)) {
      return false;
    }
    if (!words.length) return true;
    const text = [
      entry.name || '',
      entry.key || '',
      ...entry.origins,
      ...entry.origins.map(siteHost),
      entry.mesh && entry.mesh.alias ? entry.mesh.alias : ''
    ].join(' ').toLowerCase();
    return words.every((w) => text.includes(w));
  });
}
