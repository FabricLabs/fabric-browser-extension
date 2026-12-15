'use strict';

/**
 * Where the Passport contract (the local Statechain) lives: Passport's
 * extension-origin IndexedDB (`privateStore`), one record per master key.
 * Pages and content scripts cannot read it. A Passport restored from another
 * seed starts its own contract and leaves the old one in place.
 *
 * One writer per seed: every change re-reads the stored chain and is applied
 * and saved in one IndexedDB transaction, so the popup and the Settings page
 * build on each other's entries instead of overwriting them. Genesis is
 * written only when no record exists; a record that is there but does not
 * read is reported and never replaced.
 */

import { privateGet, privateUpdate } from './privateStore';
import {
  createPassportContract,
  passportMasterInfo,
  readPassportContract,
  type PassportContractChain
} from './passportContract';

const KEY_PREFIX = 'passport.contract.';

export const UNREADABLE_CONTRACT = 'Your stored Passport contract could not be read (damaged, or written by a newer Passport). It was left as it is.';

function storeKey (masterPubkey: string): string {
  return KEY_PREFIX + String(masterPubkey || '').toLowerCase();
}

/**
 * This master's contract, written now (its genesis) when there is none.
 * `created` says this call wrote the genesis. Throws `UNREADABLE_CONTRACT`
 * when a stored record does not read, without touching it.
 */
export async function loadPassportContract (master: string): Promise<{ chain: PassportContractChain; created: boolean }> {
  const info = passportMasterInfo(master);
  const key = storeKey(info.pubkey);
  const stored = await privateGet(key);
  if (stored !== undefined) {
    const chain = readPassportContract(stored, info);
    if (!chain) throw new Error(UNREADABLE_CONTRACT);
    return { chain, created: false };
  }
  let created = false;
  const saved = await privateUpdate(key, (current) => {
    if (current !== undefined) return undefined;
    created = true;
    return createPassportContract(master);
  });
  const chain = readPassportContract(saved, info);
  if (!chain) throw new Error(UNREADABLE_CONTRACT);
  return { chain, created };
}

/**
 * Apply `change` to the stored chain (the latest, whichever page wrote it) and
 * save the result in the same transaction. `change` must be synchronous and
 * return the chain it was given when there is nothing to do.
 */
export async function updatePassportContract (master: string, change: (chain: PassportContractChain) => PassportContractChain): Promise<{ chain: PassportContractChain; changed: boolean }> {
  const info = passportMasterInfo(master);
  let changed = false;
  const saved = await privateUpdate(storeKey(info.pubkey), (current) => {
    const chain = readPassportContract(current, info);
    if (!chain) throw new Error(current === undefined ? 'There is no Passport contract to update yet.' : UNREADABLE_CONTRACT);
    const next = change(chain);
    if (next === chain) return undefined;
    changed = true;
    return next;
  });
  const chain = readPassportContract(saved, info);
  if (!chain) throw new Error(UNREADABLE_CONTRACT);
  return { chain, changed };
}
