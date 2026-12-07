'use strict';

/**
 * Sites the user signed in to, and which identity each one saw. Kept in
 * the extension's private store under a MAC keyed from the unlocked master, so a
 * forged entry is ignored.
 */

import { privateGet, privateSet } from './privateStore';
import { openRecord, recordMacKey, sealRecord } from './recordSeal';
import { peerKey, withoutKeys, type SiteSignInRecord } from './peerBook';

export const SIGNED_IN_SITES_KEY = 'fabric.passport.sites';
const RECORD_NAME = 'signed-in-sites';
const MAX_SITES = 500;

/** `main`: the account identity; `pairwise`: this site's own; `linked`: a linked signer answered. */
export type SiteIdentityKind = 'main' | 'pairwise' | 'linked';

/** One site: when, which identity, and (newer records) the site's key and the account and key it saw. */
export type SignedInSite = SiteSignInRecord;

/** What a sign-in showed the site, beyond the identity kind. */
export type SignInDetails = {
  /** x-only key that signed the site's challenge, or null when unsigned. */
  key?: string | null;
  account?: number;
  network?: string;
  /** The identity pubkey the site saw. */
  pubkey?: string | null;
};

export async function readSignedInSites (master: string): Promise<Record<string, SignedInSite>> {
  if (!master || typeof chrome === 'undefined') return {};
  const data = await openRecord<Record<string, SignedInSite>>(await recordMacKey(master), RECORD_NAME, await privateGet(SIGNED_IN_SITES_KEY));
  return data && typeof data === 'object' ? data : {};
}

/** Pure: the record after one more sign-in. */
export function withSiteSignIn (
  sites: Record<string, SignedInSite>,
  origin: string,
  identity: SiteIdentityKind,
  details: SignInDetails = {},
  now: number = Date.now()
): Record<string, SignedInSite> {
  const prev = sites[origin];
  const next: SignedInSite = { first: prev ? prev.first : now, last: now, identity };
  const key = peerKey(details.key) || (prev ? peerKey(prev.key) : null);
  if (key) next.key = key;
  if (Number.isInteger(details.account) && typeof details.network === 'string') {
    next.account = Number(details.account);
    next.network = details.network;
    next.pubkey = details.pubkey || null;
  }
  const all = Object.assign({}, sites, { [origin]: next });
  return Object.fromEntries(Object.entries(all).sort((a, b) => b[1].last - a[1].last).slice(0, MAX_SITES));
}

async function writeSites (master: string, sites: Record<string, SignedInSite>): Promise<void> {
  await privateSet(SIGNED_IN_SITES_KEY, await sealRecord(await recordMacKey(master), RECORD_NAME, sites));
}

export async function rememberSignIn (
  master: string,
  origin: string,
  identity: SiteIdentityKind,
  details: SignInDetails = {},
  now: number = Date.now()
): Promise<void> {
  if (!master || typeof chrome === 'undefined') return;
  await writeSites(master, withSiteSignIn(await readSignedInSites(master), origin, identity, details, now));
}

/** Forget sign-ins to these origins: the next sign-in there is a new site again. */
export async function forgetSignIns (master: string, origins: string[]): Promise<void> {
  if (!master || typeof chrome === 'undefined' || !origins.length) return;
  await writeSites(master, withoutKeys(await readSignedInSites(master), origins));
}
