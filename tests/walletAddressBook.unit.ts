'use strict';

import assert from 'assert';
import {
  ADDRESS_SCAN_LIMIT,
  GAP_LIMIT,
  addressBookKey,
  claimChangeIndex,
  currentReceive,
  emptyAddressBook,
  issueReceive,
  lastReceiveIndex,
  migrateAddressBook,
  nextReceive,
  readAddressBook,
  receiveGap,
  takeChangeIndex,
  updateAddressBook,
  loadAddressBook,
  eraseAddressBooks,
  walletIdFor,
  type WalletAddressBook
} from '../src/utils/walletAddressBook';

/** Stand-in derivation: distinct, stable addresses per wallet, chain, and index. */
const deriveFor = (seed: string) => (chain: number, index: number) => `bcrt1q${seed}${chain}x${index}`;
const derive = deriveFor('a');
const never = () => false;

describe('walletAddressBook', function () {
  it('records handed-out receive addresses newest first, once per index', function () {
    let book = emptyAddressBook('regtest:0', 'w');
    assert.strictEqual(lastReceiveIndex(book), -1);
    book = issueReceive(book, 0, 'bcrt1qa', Date.UTC(2026, 11, 5));
    book = issueReceive(book, 1, 'bcrt1qb', Date.UTC(2026, 11, 6));
    assert.strictEqual(issueReceive(book, 1, 'bcrt1qb'), book);
    assert.deepStrictEqual(book.receive.map((r) => r.index), [1, 0]);
    assert.strictEqual(lastReceiveIndex(book), 1);
    assert.throws(() => issueReceive(book, ADDRESS_SCAN_LIMIT, 'x'), /past the 1000/);
  });

  it('hands out change indexes past those already used, never the same one twice', function () {
    const book = emptyAddressBook('regtest:0', 'w');
    const first = takeChangeIndex(book);
    assert.strictEqual(first.index, 0);
    assert.strictEqual(takeChangeIndex(first.book).index, 1);
    assert.strictEqual(takeChangeIndex(first.book, 7).index, 7);
    assert.strictEqual(takeChangeIndex(takeChangeIndex(first.book, 7).book).index, 8);
    assert.throws(() => takeChangeIndex({ ...book, changeNext: ADDRESS_SCAN_LIMIT }), /all 1000 change addresses/);
  });

  it('claims a reviewed change index only while it is still the next one', function () {
    const book = emptyAddressBook('regtest:0', 'w');
    const claimed = claimChangeIndex(book, 0);
    assert.ok(claimed && claimed.changeNext === 1);
    // Another page signed with index 0 meanwhile: a review made with 0 is stale.
    assert.strictEqual(claimChangeIndex(claimed!, 0), null);
    // Coins seen at change index 4 move the next one past it.
    assert.strictEqual(claimChangeIndex(book, 0, 5), null);
    assert.strictEqual(claimChangeIndex(book, 5, 5)!.changeNext, 6);
  });

  it('is scoped to one wallet: another seed on the same account reads nothing', function () {
    const a = walletIdFor('tpubA');
    const b = walletIdFor('tpubB');
    assert.match(a, /^[0-9a-f]{16}$/);
    assert.notStrictEqual(a, b);
    assert.notStrictEqual(addressBookKey('regtest:0', a), addressBookKey('regtest:0', b));
    const book = issueReceive(emptyAddressBook('regtest:0', a), 3, 'bcrt1qc');
    const stored = JSON.parse(JSON.stringify(book));
    assert.strictEqual(readAddressBook(stored, 'regtest:0', a).receive.length, 1);
    assert.strictEqual(readAddressBook(stored, 'regtest:0', b).receive.length, 0);
    assert.strictEqual(readAddressBook(stored, 'regtest:1', a).receive.length, 0);
    assert.strictEqual(readAddressBook({ type: 'x' }, 'regtest:0', a).changeNext, 0);
  });

  it('adopts a first-version book only for addresses this wallet derives', function () {
    const legacy = {
      type: 'PassportAddressBook',
      v: 1,
      pair: 'regtest:0',
      receive: [
        { index: 0, address: derive(0, 0), at: '2026-12-01T00:00:00.000Z' },
        { index: 1, address: derive(0, 1), at: '2026-12-02T00:00:00.000Z' }
      ],
      changeNext: 4
    };
    const mine = migrateAddressBook(legacy, 'regtest:0', 'wa', derive);
    assert.deepStrictEqual(mine.receive.map((r) => r.index), [0, 1]);
    assert.strictEqual(mine.changeNext, 4);
    const theirs = migrateAddressBook(legacy, 'regtest:0', 'wb', deriveFor('b'));
    assert.deepStrictEqual(theirs.receive, []);
    assert.strictEqual(theirs.changeNext, 0);
  });

  describe('receive addresses', function () {
    it('hands out index 0 on the first visit and keeps showing it while unused', function () {
      const first = currentReceive(emptyAddressBook('regtest:0', 'w'), never, derive);
      assert.ok(first.ok && first.issued && first.index === 0);
      const again = currentReceive((first as any).book, never, derive);
      assert.ok(again.ok && !again.issued && again.index === 0);
    });

    it('moves on once the shown address has received coins', function () {
      let book: WalletAddressBook = (currentReceive(emptyAddressBook('regtest:0', 'w'), never, derive) as any).book;
      const used = new Set([derive(0, 0)]);
      const next = currentReceive(book, (a) => used.has(a), derive);
      assert.ok(next.ok && next.issued && next.index === 1 && next.address === derive(0, 1));
      book = (next as any).book;
      assert.deepStrictEqual(book.receive.map((r) => r.index), [1, 0]);
    });

    it('skips indexes the node already shows holding coins (a restored seed)', function () {
      const r = currentReceive(emptyAddressBook('regtest:0', 'w'), never, derive, 6);
      assert.ok(r.ok && r.index === 6);
    });

    it('stops at the gap limit, unless the newest address has been used', function () {
      let book = emptyAddressBook('regtest:0', 'w');
      for (let i = 0; i < GAP_LIMIT; i++) book = issueReceive(book, i, derive(0, i));
      assert.strictEqual(receiveGap(book, never, derive), GAP_LIMIT);
      const refused = nextReceive(book, never, derive);
      assert.ok(!refused.ok && /20 addresses in a row/.test(refused.error));
      // Coins at index 5 close the gap behind it.
      const used = new Set([derive(0, 5)]);
      assert.strictEqual(receiveGap(book, (a) => used.has(a), derive), GAP_LIMIT - 1 - 5);
      assert.ok(nextReceive(book, (a) => used.has(a), derive).ok);
    });

    it('stops at the end of the range the node scans', function () {
      const book = issueReceive(emptyAddressBook('regtest:0', 'w'), ADDRESS_SCAN_LIMIT - 1, derive(0, ADDRESS_SCAN_LIMIT - 1));
      const used = new Set([derive(0, ADDRESS_SCAN_LIMIT - 1)]);
      const r = currentReceive(book, (a) => used.has(a), derive);
      assert.ok(!r.ok && /all 1000 receive addresses/.test(r.error));
    });
  });

  describe('storage', function () {
    const memory = new Map<string, string>();
    const saved = (globalThis as any).localStorage;

    before(function () {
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

    it('updates the latest stored book and erases every wallet\'s books', async function () {
      const pair = 'regtest:0';
      const first = await updateAddressBook(pair, 'wa', (b) => takeChangeIndex(b).book);
      assert.strictEqual(first.changeNext, 1);
      // A second page working from a stale copy still builds on the stored one.
      const second = await updateAddressBook(pair, 'wa', (b) => takeChangeIndex(b).book);
      assert.strictEqual(second.changeNext, 2);
      // Returning null leaves it alone.
      assert.strictEqual((await updateAddressBook(pair, 'wa', () => null)).changeNext, 2);
      await updateAddressBook(pair, 'wb', (b) => issueReceive(b, 0, 'x'));
      assert.strictEqual((await loadAddressBook(pair, 'wa', derive)).changeNext, 2);

      memory.set('passport.addresses.regtest:1', JSON.stringify({
        type: 'PassportAddressBook', v: 1, pair: 'regtest:1', receive: [{ index: 2, address: derive(0, 2), at: 'x' }], changeNext: 3
      }));
      const migrated = await loadAddressBook('regtest:1', 'wa', derive);
      assert.deepStrictEqual(migrated.receive.map((r) => r.index), [2]);
      assert.strictEqual(memory.has('passport.addresses.regtest:1'), false, 'the old key is removed once adopted');

      memory.set('unrelated', '1');
      assert.strictEqual(await eraseAddressBooks(), 3);
      assert.deepStrictEqual([...memory.keys()], ['unrelated']);
    });
  });
});
