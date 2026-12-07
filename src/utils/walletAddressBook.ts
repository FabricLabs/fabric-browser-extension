'use strict';

/**
 * Addresses Passport has handed out for one account (network + account
 * number): every receive address shown, with when, and the next change index.
 * Kept in the extension-origin IndexedDB (`privateStore`); addresses are
 * derived again from the xpub on use, never trusted from here.
 */

import { privateGet, privateSet } from './privateStore';

export const ADDRESS_BOOK_MAX = 1000;

export interface IssuedAddress {
  index: number;
  address: string;
  at: string;
}

export interface WalletAddressBook {
  type: 'PassportAddressBook';
  v: 1;
  /** `network:account`. */
  pair: string;
  receive: IssuedAddress[];
  /** Next unused change index (`…/1/i`). */
  changeNext: number;
}

export function emptyAddressBook (pair: string): WalletAddressBook {
  return { type: 'PassportAddressBook', v: 1, pair, receive: [], changeNext: 0 };
}

export function readAddressBook (value: unknown, pair: string): WalletAddressBook {
  const v = value as WalletAddressBook | null;
  if (!v || v.type !== 'PassportAddressBook' || v.v !== 1 || v.pair !== pair || !Array.isArray(v.receive)) return emptyAddressBook(pair);
  const receive = v.receive.filter((r) => r && Number.isInteger(r.index) && r.index >= 0 && typeof r.address === 'string');
  return { ...v, receive, changeNext: Number.isInteger(v.changeNext) && v.changeNext >= 0 ? v.changeNext : 0 };
}

/** Highest receive index handed out, or -1. */
export function lastReceiveIndex (book: WalletAddressBook): number {
  return book.receive.reduce((n, r) => Math.max(n, r.index), -1);
}

/** Record that `address` (at `index`) was shown; the same index twice is one entry. */
export function issueReceive (book: WalletAddressBook, index: number, address: string, now: number = Date.now()): WalletAddressBook {
  if (book.receive.some((r) => r.index === index)) return book;
  const receive = book.receive.concat({ index, address, at: new Date(now).toISOString() })
    .sort((a, b) => b.index - a.index)
    .slice(0, ADDRESS_BOOK_MAX);
  return { ...book, receive };
}

/** The change index to use now, and the book with it spent. */
export function takeChangeIndex (book: WalletAddressBook, atLeast = 0): { index: number; book: WalletAddressBook } {
  const index = Math.max(book.changeNext, atLeast);
  return { index, book: { ...book, changeNext: index + 1 } };
}

const KEY_PREFIX = 'passport.addresses.';

export async function loadAddressBook (pair: string): Promise<WalletAddressBook> {
  return readAddressBook(await privateGet(KEY_PREFIX + pair), pair);
}

export async function saveAddressBook (book: WalletAddressBook): Promise<void> {
  await privateSet(KEY_PREFIX + book.pair, book);
}
