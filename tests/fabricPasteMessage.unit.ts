'use strict';

import assert from 'assert';
import {
  createFabricMessage,
  inspectFabricFrame,
  looksLikeFabricMessage,
  readFabricMessage,
  xOnlyPubkey
} from '../src/utils/fabricPasteMessage';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../src/utils/loadFabricPassport');

function check (r: any, id: string) {
  return r.checks.find((c: any) => c.id === id);
}

describe('fabricPasteMessage (Create / Read Message)', function () {
  before(function () {
    if (!core.Message || !core.fabricUri) this.skip();
  });

  const key = () => new core.Key();
  const priv = (k: any) => k.private.toString('hex');
  const pub = (k: any) => k.public.encodeCompressed('hex');

  it('creates a signed fabric: ChatMessage that verifies', function () {
    const k = key();
    const created = createFabricMessage('o7 meet at Port Olisar', priv(k), Date.UTC(2026, 11, 5));
    assert.ok(created.uri.startsWith('fabric:'));
    assert.ok(looksLikeFabricMessage(created.uri));
    assert.strictEqual(created.verified, true);
    assert.strictEqual(created.author, xOnlyPubkey(pub(k)));
    assert.match(created.signature || '', /^[0-9a-f]{128}$/);

    const read = readFabricMessage(`  ${created.uri}\n`);
    assert.strictEqual(read.ok, true);
    if (!read.ok) return;
    assert.strictEqual(read.verified, true);
    assert.strictEqual(read.signed, true);
    assert.strictEqual(read.author, created.author);
    assert.strictEqual(read.content, 'o7 meet at Port Olisar');
    assert.strictEqual(read.created, '2026-12-05T00:00:00.000Z');
    assert.strictEqual(read.type, 'ChatMessage');
    assert.deepStrictEqual(read.checks.map((c) => c.ok), [true, true, true]);
  });

  it('agrees with core decodeFabricUri on a valid frame', function () {
    const { uri, author } = createFabricMessage('agree', priv(key()));
    const decoded = core.fabricUri.decodeFabricUri(uri);
    assert.strictEqual(decoded.ok, true);
    assert.strictEqual(decoded.author, author);
  });

  it('checks the expected signer (compressed or x-only)', function () {
    const k = key();
    const other = key();
    const { uri } = createFabricMessage('who wrote this', priv(k));
    const good = readFabricMessage(uri, { expectedSigner: pub(k) });
    assert.ok(good.ok && good.verified && check(good, 'signer').ok === true);
    const goodX = readFabricMessage(uri, { expectedSigner: xOnlyPubkey(pub(k)) || '' });
    assert.ok(goodX.ok && goodX.verified);
    const bad = readFabricMessage(uri, { expectedSigner: pub(other) });
    assert.ok(bad.ok && !bad.verified && check(bad, 'signer').ok === false);
    assert.strictEqual(check(bad, 'signature').ok, true);
    const junk = readFabricMessage(uri, { expectedSigner: 'not a key' });
    assert.ok(junk.ok && !junk.verified);
  });

  it('reports a changed body as a hash failure', function () {
    const { uri } = createFabricMessage('hello', priv(key()));
    const bytes = Buffer.from(core.fabricUri.parseFabricUriBytes(uri).buffer);
    bytes[bytes.length - 3] ^= 0x01;
    const read = inspectFabricFrame(bytes);
    assert.ok(read.ok);
    if (!read.ok) return;
    assert.strictEqual(read.verified, false);
    assert.strictEqual(check(read, 'hash').ok, false);
    assert.strictEqual(check(read, 'signature').ok, false);
  });

  it('reports a forged signature (body and hash intact)', function () {
    const { uri } = createFabricMessage('hello', priv(key()));
    const bytes = Buffer.from(core.fabricUri.parseFabricUriBytes(uri).buffer);
    bytes[150] ^= 0x01;
    const read = readFabricMessage(core.fabricUri.encodeFabricUri(bytes));
    assert.ok(read.ok);
    if (!read.ok) return;
    assert.strictEqual(check(read, 'hash').ok, true);
    assert.strictEqual(check(read, 'signature').ok, false);
    assert.strictEqual(read.verified, false);
  });

  it('reports a swapped author as an invalid signature', function () {
    const { uri } = createFabricMessage('hello', priv(key()));
    const bytes = Buffer.from(core.fabricUri.parseFabricUriBytes(uri).buffer);
    Buffer.from(xOnlyPubkey(pub(key())) || '', 'hex').copy(bytes, 40);
    const read = readFabricMessage(core.fabricUri.encodeFabricUri(bytes));
    assert.ok(read.ok && !read.verified && check(read, 'signature').ok === false);
  });

  it('reads an unsigned frame as not verified', function () {
    const msg = core.Message.fromVector(['ChatMessage', JSON.stringify({ object: { content: 'anon' } })]);
    const read = readFabricMessage(core.fabricUri.encodeFabricUri(msg));
    assert.ok(read.ok);
    if (!read.ok) return;
    assert.strictEqual(read.signed, false);
    assert.strictEqual(read.author, null);
    assert.strictEqual(read.verified, false);
    assert.strictEqual(check(read, 'signature').ok, null);
    assert.strictEqual(read.content, 'anon');
  });

  it('rejects text that is not a fabric: string', function () {
    assert.strictEqual(readFabricMessage('hello').ok, false);
    assert.strictEqual(readFabricMessage('').ok, false);
    assert.strictEqual(readFabricMessage('fabric:AAAA').ok, false);
    assert.throws(() => createFabricMessage('   ', priv(key())));
    assert.throws(() => createFabricMessage('hi', 'nope'));
  });
});
