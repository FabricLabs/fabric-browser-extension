'use strict';

/**
 * Where the Passport contract (the local Statechain) lives: Passport's
 * extension-origin IndexedDB (`privateStore`), one record per master key.
 * Pages and content scripts cannot read it. A Passport restored from another
 * seed starts its own contract and leaves the old one in place.
 */

import { privateGet, privateSet } from './privateStore';
import {
  createPassportContract,
  passportMasterInfo,
  readPassportContract,
  type PassportContractChain
} from './passportContract';

const KEY_PREFIX = 'passport.contract.';

function storeKey (masterPubkey: string): string {
  return KEY_PREFIX + String(masterPubkey || '').toLowerCase();
}

/**
 * This master's contract, or a new one (its genesis) when there is none.
 * `created` says the caller should save it.
 */
export async function loadPassportContract (master: string): Promise<{ chain: PassportContractChain; created: boolean }> {
  const info = passportMasterInfo(master);
  const stored = readPassportContract(await privateGet(storeKey(info.pubkey)), info);
  if (stored) return { chain: stored, created: false };
  return { chain: createPassportContract(master), created: true };
}

export async function savePassportContract (chain: PassportContractChain): Promise<void> {
  await privateSet(storeKey(chain.master.pubkey), chain);
}
