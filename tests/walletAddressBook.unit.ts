'use strict';

import assert from 'assert';
import { emptyAddressBook, issueReceive, lastReceiveIndex, readAddressBook, takeChangeIndex } from '../src/utils/walletAddressBook';

describe('walletAddressBook', function () {
  it('records handed-out receive addresses newest first, once per index', function () {
    let book = emptyAddressBook('regtest:0');
    assert.strictEqual(lastReceiveIndex(book), -1);
    book = issueReceive(book, 0, 'bcrt1qa', Date.UTC(2026, 11, 5));
    book = issueReceive(book, 1, 'bcrt1qb', Date.UTC(2026, 11, 6));
    assert.strictEqual(issueReceive(book, 1, 'bcrt1qb'), book);
    assert.deepStrictEqual(book.receive.map((r) => r.index), [1, 0]);
    assert.strictEqual(lastReceiveIndex(book), 1);
  });

  it('hands out change indexes past those already used', function () {
    const book = emptyAddressBook('regtest:0');
    const first = takeChangeIndex(book);
    assert.strictEqual(first.index, 0);
    assert.strictEqual(takeChangeIndex(first.book).index, 1);
    assert.strictEqual(takeChangeIndex(first.book, 7).index, 7);
    assert.strictEqual(takeChangeIndex(takeChangeIndex(first.book, 7).book).index, 8);
  });

  it('reads back only its own account', function () {
    const book = issueReceive(emptyAddressBook('regtest:0'), 3, 'bcrt1qc');
    const stored = JSON.parse(JSON.stringify(book));
    assert.strictEqual(readAddressBook(stored, 'regtest:0').receive.length, 1);
    assert.strictEqual(readAddressBook(stored, 'regtest:1').receive.length, 0);
    assert.strictEqual(readAddressBook({ type: 'x' }, 'regtest:0').changeNext, 0);
  });
});
