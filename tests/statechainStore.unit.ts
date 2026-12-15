'use strict';

/**
 * The Passport contract on disk: genesis only when nothing is stored, a
 * record that does not read is never replaced, and two pages writing build
 * on each other's entries.
 */

import assert from 'assert';
import { linkPeer, listMessages, passportContractAvailable } from '../src/utils/passportContract';
import { UNREADABLE_CONTRACT, loadPassportContract, updatePassportContract } from '../src/utils/statechainStore';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../src/utils/loadFabricPassport');

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

describe('statechainStore', function () {
  const memory = new Map<string, string>();
  const saved = (globalThis as any).localStorage;
  let master: string;

  before(function () {
    if (!core.accountKeys || !passportContractAvailable()) this.skip();
    master = core.accountKeys.importSeed(PHRASE);
    (globalThis as any).localStorage = {
      getItem: (k: string) => (memory.has(k) ? memory.get(k)! : null),
      setItem: (k: string, v: string) => { memory.set(k, String(v)); },
      removeItem: (k: string) => { memory.delete(k); },
      key: (i: number) => [...memory.keys()][i] ?? null,
      get length () { return memory.size; }
    };
  });

  after(function () {
    (globalThis as any).localStorage = saved;
  });

  beforeEach(function () {
    memory.clear();
  });

  const link = (origin: string) => ({
    key: null, kind: 'site' as const, origin, label: origin, identity: 'main' as const, network: 'regtest', account: 0, pubkey: null
  });

  it('writes genesis once, then loads what is stored', async function () {
    const first = await loadPassportContract(master);
    assert.strictEqual(first.created, true);
    const again = await loadPassportContract(master);
    assert.strictEqual(again.created, false);
    assert.strictEqual(again.chain.head, first.chain.head);
  });

  it('leaves a stored record that does not read as it is', async function () {
    const { chain } = await loadPassportContract(master);
    const key = [...memory.keys()].find((k) => k.startsWith('passport.contract.'))!;
    const damaged = JSON.stringify({ ...chain, v: 99 });
    memory.set(key, damaged);
    await assert.rejects(loadPassportContract(master), (err: Error) => err.message === UNREADABLE_CONTRACT);
    await assert.rejects(updatePassportContract(master, (c) => c), (err: Error) => err.message === UNREADABLE_CONTRACT);
    assert.strictEqual(memory.get(key), damaged);
  });

  it('applies each page\'s change to the latest stored chain', async function () {
    const { chain: popupView } = await loadPassportContract(master);
    const settingsView = popupView;
    // Settings links a site; the popup, still holding the older view, links another.
    const a = await updatePassportContract(master, (c) => linkPeer(c, master, link('https://a.example')));
    const b = await updatePassportContract(master, (c) => linkPeer(c, master, link('https://b.example')));
    assert.ok(a.changed && b.changed);
    assert.strictEqual(b.chain.frames.length, popupView.frames.length + 2, 'neither change was lost');
    assert.notStrictEqual(b.chain.head, settingsView.head);
    const reloaded = await loadPassportContract(master);
    assert.strictEqual(reloaded.chain.head, b.chain.head);
    assert.ok(Array.isArray(listMessages(reloaded.chain)));
    // No change writes nothing.
    const same = await updatePassportContract(master, (c) => c);
    assert.strictEqual(same.changed, false);
  });
});
