'use strict';

/**
 * Addresses Passport has handed out for one wallet account, and the coins a
 * payment it sent is still spending.
 *
 * - Scoped to the wallet, not just `network:account`: the key and the record
 *   carry a wallet id (a hash of the account's SegWit xpub), so a different
 *   seed restored on the same account never sees another wallet's addresses.
 * - Receive: every address shown, with when. A shown address that has
 *   received coins is not shown again as the current one; the next index is.
 *   New addresses stop at the gap limit (20 unused past the last used one,
 *   what a wallet restoring the seed looks ahead) and at the node's scan
 *   range (indices 0–999).
 * - Change: the next unused change index (`…/1/i`), claimed when a payment is
 *   signed, so no change address is ever used twice.
 * - Pending spends: coins in a payment Passport broadcast (or may have) stay
 *   held until the chain shows them spent, so another payment does not spend
 *   them again (and, since payments signal replace-by-fee, replace the first).
 *
 * Kept in the extension-origin IndexedDB (`privateStore`) and updated in one
 * transaction, so the popup and the Settings page cannot undo each other's
 * change. Addresses are derived again from the xpub on use, never trusted
 * from here.
 */

import * as bitcoin from 'bitcoinjs-lib';
import {
  privateGet, privateRemove, privateRemovePrefix, privateUpdate
} from './privateStore';

/** The node scans indices 0–999 of each chain (`scantxoutset` range). */
export const ADDRESS_SCAN_LIMIT = 1000;
/** Kept for callers of the first version; same as the scan limit. */
export const ADDRESS_BOOK_MAX = ADDRESS_SCAN_LIMIT;
/** Unused receive addresses a restoring wallet looks past the last used one (BIP44). */
export const GAP_LIMIT = 20;
/** A pending spend still unconfirmed after this long is let go (the mempool's own expiry). */
export const PENDING_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const PENDING_MAX = 100;

const KEY_PREFIX = 'passport.addresses.';

export interface IssuedAddress {
  index: number;
  address: string;
  at: string;
}

export interface PendingSpend {
  txid: string;
  /** Coin ids (`txid:vout`) this payment spends. */
  inputs: string[];
  at: string;
  /** `sent`: the node relayed it. `unknown`: the relay gave no clear answer. */
  outcome: 'sent' | 'unknown';
}

export interface WalletAddressBook {
  type: 'PassportAddressBook';
  v: 2;
  /** `network:account`. */
  pair: string;
  /** `walletIdFor(segwitXpub)`. */
  wallet: string;
  receive: IssuedAddress[];
  /** Next unused change index (`…/1/i`). */
  changeNext: number;
  pending: PendingSpend[];
}

/** Derives the address at `chain` (0 receive, 1 change) / `index`, or null. */
export type DeriveAddress = (chain: number, index: number) => string | null;

/** Short, stable id of a wallet account: 16 hex of sha256(SegWit account xpub). */
export function walletIdFor (xpub: string): string {
  const digest = bitcoin.crypto.sha256(Buffer.from(String(xpub || '').trim(), 'utf8'));
  return Buffer.from(digest).toString('hex').slice(0, 16);
}

export function addressBookKey (pair: string, wallet: string): string {
  return `${KEY_PREFIX}${pair}.${wallet}`;
}

export function emptyAddressBook (pair: string, wallet = ''): WalletAddressBook {
  return {
    type: 'PassportAddressBook', v: 2, pair, wallet, receive: [], changeNext: 0, pending: []
  };
}

function isIndex (n: unknown): n is number {
  return Number.isInteger(n) && (n as number) >= 0 && (n as number) < ADDRESS_SCAN_LIMIT;
}

function readPending (value: unknown): PendingSpend[] {
  if (!Array.isArray(value)) return [];
  return value.filter((p) => p
    && /^[0-9a-f]{64}$/.test(String(p.txid))
    && Array.isArray(p.inputs)
    && p.inputs.every((id: unknown) => /^[0-9a-f]{64}:\d+$/.test(String(id)))
    && typeof p.at === 'string'
    && (p.outcome === 'sent' || p.outcome === 'unknown'))
    .slice(0, PENDING_MAX);
}

/** This wallet's book from a stored value; an empty one when the value is another wallet's or damaged. */
export function readAddressBook (value: unknown, pair: string, wallet = ''): WalletAddressBook {
  const v = value as Partial<WalletAddressBook> | null;
  if (!v || v.type !== 'PassportAddressBook' || v.v !== 2 || v.pair !== pair || v.wallet !== wallet || !Array.isArray(v.receive)) {
    return emptyAddressBook(pair, wallet);
  }
  const receive = v.receive.filter((r) => r && isIndex(r.index) && typeof r.address === 'string' && typeof r.at === 'string');
  return {
    type: 'PassportAddressBook',
    v: 2,
    pair,
    wallet,
    receive,
    changeNext: isIndex(v.changeNext) || v.changeNext === ADDRESS_SCAN_LIMIT ? v.changeNext as number : 0,
    pending: readPending(v.pending)
  };
}

/**
 * Adopt a first-version book (keyed by `network:account` only). Only receive
 * addresses that this wallet derives at the same index are kept, so a book
 * left by another seed contributes nothing.
 */
export function migrateAddressBook (value: unknown, pair: string, wallet: string, derive: DeriveAddress): WalletAddressBook {
  const v = value as { type?: string; v?: number; pair?: string; receive?: IssuedAddress[]; changeNext?: number } | null;
  const book = emptyAddressBook(pair, wallet);
  if (!v || v.type !== 'PassportAddressBook' || v.v !== 1 || v.pair !== pair || !Array.isArray(v.receive)) return book;
  const receive = v.receive.filter((r) => r && isIndex(r.index) && typeof r.address === 'string' && derive(0, r.index) === r.address)
    .map((r) => ({ index: r.index, address: r.address, at: typeof r.at === 'string' ? r.at : new Date(0).toISOString() }));
  if (!receive.length) return book;
  return { ...book, receive, changeNext: isIndex(v.changeNext) ? v.changeNext : 0 };
}

/** Highest receive index handed out, or -1. */
export function lastReceiveIndex (book: WalletAddressBook): number {
  return book.receive.reduce((n, r) => Math.max(n, r.index), -1);
}

/** Record that `address` (at `index`) was shown; the same index twice is one entry. */
export function issueReceive (book: WalletAddressBook, index: number, address: string, now: number = Date.now()): WalletAddressBook {
  if (!isIndex(index)) throw new RangeError(`Receive index ${index} is past the ${ADDRESS_SCAN_LIMIT} addresses the node scans.`);
  if (book.receive.some((r) => r.index === index)) return book;
  const receive = book.receive.concat({ index, address, at: new Date(now).toISOString() })
    .sort((a, b) => b.index - a.index);
  return { ...book, receive };
}

/** Unused receive addresses handed out past the last one that has received coins. */
export function receiveGap (book: WalletAddressBook, isUsed: (address: string) => boolean, derive: DeriveAddress): number {
  const last = lastReceiveIndex(book);
  let lastUsed = -1;
  for (const r of book.receive) {
    const address = derive(0, r.index) || r.address;
    if (r.index > lastUsed && isUsed(address)) lastUsed = r.index;
  }
  return last - lastUsed;
}

export type ReceiveChoice =
  | { ok: true; index: number; address: string; book: WalletAddressBook; issued: boolean }
  | { ok: false; error: string };

/**
 * The receive address to show: the newest one handed out while it has not
 * received coins, otherwise a new one (past any index already seen holding
 * coins, `atLeast`). The first visit hands out index 0.
 */
export function currentReceive (book: WalletAddressBook, isUsed: (address: string) => boolean, derive: DeriveAddress, atLeast = 0, now: number = Date.now()): ReceiveChoice {
  const last = lastReceiveIndex(book);
  if (last >= 0) {
    const address = derive(0, last);
    if (!address) return { ok: false, error: 'Could not derive a receive address.' };
    if (!isUsed(address) && last >= atLeast) {
      return {
        ok: true, index: last, address, book, issued: false
      };
    }
  }
  return nextReceive(book, isUsed, derive, atLeast, now, true);
}

/**
 * Hand out a new receive address. Refused at the gap limit (the user can show
 * an unused one again instead) and past the node's scan range.
 * @param replacingUsed The newest address has received coins, so this one
 *   replaces it and does not widen the gap.
 */
export function nextReceive (book: WalletAddressBook, isUsed: (address: string) => boolean, derive: DeriveAddress, atLeast = 0, now: number = Date.now(), replacingUsed = false): ReceiveChoice {
  const index = Math.max(lastReceiveIndex(book) + 1, atLeast);
  if (index >= ADDRESS_SCAN_LIMIT) {
    return { ok: false, error: `This account has handed out all ${ADDRESS_SCAN_LIMIT} receive addresses the node scans; use another account.` };
  }
  if (!replacingUsed && receiveGap(book, isUsed, derive) >= GAP_LIMIT) {
    return { ok: false, error: `${GAP_LIMIT} addresses in a row have not received anything. A wallet restoring this seed stops looking after ${GAP_LIMIT}, so show one of those again instead.` };
  }
  const address = derive(0, index);
  if (!address) return { ok: false, error: 'Could not derive a receive address.' };
  return {
    ok: true, index, address, book: issueReceive(book, index, address, now), issued: true
  };
}

/** The change index to use now (past `atLeast`, the highest change index seen holding coins + 1). */
export function peekChangeIndex (book: WalletAddressBook, atLeast = 0): number {
  return Math.max(book.changeNext, atLeast);
}

/** The change index to use now, and the book with it spent. */
export function takeChangeIndex (book: WalletAddressBook, atLeast = 0): { index: number; book: WalletAddressBook } {
  const index = peekChangeIndex(book, atLeast);
  if (index >= ADDRESS_SCAN_LIMIT) throw new RangeError(`This account has used all ${ADDRESS_SCAN_LIMIT} change addresses the node scans; use another account.`);
  return { index, book: { ...book, changeNext: index + 1 } };
}

/**
 * Spend the change index a payment was reviewed with. Null when another page
 * has spent it since (the payment must be reviewed again with a new one).
 */
export function claimChangeIndex (book: WalletAddressBook, reviewed: number, atLeast = 0): WalletAddressBook | null {
  if (peekChangeIndex(book, atLeast) !== reviewed) return null;
  return takeChangeIndex(book, atLeast).book;
}

/** Hold the coins of a payment that was (or may have been) broadcast. */
export function addPendingSpend (book: WalletAddressBook, spend: { txid: string; inputs: string[]; outcome: PendingSpend['outcome'] }, now: number = Date.now()): WalletAddressBook {
  const txid = String(spend.txid).toLowerCase();
  const others = book.pending.filter((p) => p.txid !== txid);
  const entry: PendingSpend = {
    txid, inputs: spend.inputs.map((id) => id.toLowerCase()), at: new Date(now).toISOString(), outcome: spend.outcome
  };
  return { ...book, pending: [entry, ...others].slice(0, PENDING_MAX) };
}

/**
 * Let go of pending spends the chain has settled (none of their coins is
 * unspent any more) and those older than `PENDING_MAX_AGE_MS`.
 * @param unspent Coin ids the node just listed as unspent; null when the list
 *   could not be read (then only age lets a spend go).
 */
export function prunePendingSpends (book: WalletAddressBook, unspent: Set<string> | null, now: number = Date.now()): WalletAddressBook {
  const pending = book.pending.filter((p) => {
    if (now - Date.parse(p.at) > PENDING_MAX_AGE_MS) return false;
    if (unspent && !p.inputs.some((id) => unspent.has(id))) return false;
    return true;
  });
  return pending.length === book.pending.length ? book : { ...book, pending };
}

/** Coin ids a pending payment holds. */
export function reservedCoins (book: WalletAddressBook): string[] {
  return [...new Set(book.pending.flatMap((p) => p.inputs))];
}

/**
 * This wallet's book. A first-version book for the same account is adopted
 * (addresses this wallet derives only) and its old key removed.
 */
export async function loadAddressBook (pair: string, wallet: string, derive: DeriveAddress): Promise<WalletAddressBook> {
  const key = addressBookKey(pair, wallet);
  const stored = await privateGet(key);
  if (stored !== undefined) return readAddressBook(stored, pair, wallet);
  const legacyKey = `${KEY_PREFIX}${pair}`;
  const legacy = await privateGet(legacyKey);
  if (legacy === undefined) return emptyAddressBook(pair, wallet);
  const migrated = migrateAddressBook(legacy, pair, wallet, derive);
  const saved = await privateUpdate(key, (current) => (current === undefined ? migrated : undefined));
  // A book from another seed stays put for that seed's own migration.
  if (migrated.receive.length) await privateRemove(legacyKey);
  return readAddressBook(saved, pair, wallet);
}

/**
 * Apply `change` to the latest stored book in one transaction and return the
 * result. `change` returns null to leave the book as it is.
 */
export async function updateAddressBook (pair: string, wallet: string, change: (book: WalletAddressBook) => WalletAddressBook | null): Promise<WalletAddressBook> {
  const saved = await privateUpdate(addressBookKey(pair, wallet), (current) => {
    const next = change(readAddressBook(current, pair, wallet));
    return next === null ? undefined : next;
  });
  return readAddressBook(saved, pair, wallet);
}

/** Erase every wallet's address book (Erase everything). */
export async function eraseAddressBooks (): Promise<number> {
  return privateRemovePrefix(KEY_PREFIX);
}
