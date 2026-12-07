'use strict';

import assert from 'assert';
import { buildPeerBook, peerId, peerKey, presentedWarning, siteOriginsOf } from '../src/utils/peerBook';
import { withSiteSignIn } from '../src/utils/signedInSites';

const HUB = '02' + 'ab'.repeat(32);
const HUB_X = 'ab'.repeat(32);
const MINE = '03' + '11'.repeat(32);
const SITE_KEY = '03' + '22'.repeat(32);
const T = Date.UTC(2026, 11, 6);

describe('peerBook', function () {
  it('normalizes keys to x-only and names keyless peers by origin', function () {
    assert.strictEqual(peerKey(HUB), HUB_X);
    assert.strictEqual(peerKey(HUB_X.toUpperCase()), HUB_X);
    assert.strictEqual(peerKey('nope'), null);
    assert.strictEqual(peerId(HUB, 'https://x'), HUB_X);
    assert.strictEqual(peerId(null, 'https://legacy.example'), 'web:https://legacy.example');
  });

  it('folds a web sign-in, a peer session, a registration, the relay, and a trusted Hub into one row per key', function () {
    const as = { account: 0, network: 'mainnet', identity: 'main' as const, pubkey: MINE };
    const book = buildPeerBook({
      sites: {
        'https://hub.fabric.pub': { first: T, last: T + 5, identity: 'main', key: HUB_X, account: 0, network: 'mainnet', pubkey: MINE },
        'https://legacy.example': { first: T, last: T + 1, identity: 'pairwise' }
      },
      peers: { [HUB]: { first: T + 2, last: T + 3, name: 'Fabric Hub', origins: ['https://app.example'], as: { ...as, identity: 'pairwise', pubkey: SITE_KEY } } },
      sessions: [{ sessionId: 's1', origin: 'https://app.example', peer: HUB, transport: 'ws', base: 'https://hub.fabric.pub', identity: SITE_KEY, network: 'mainnet', disclosed: [], issuedAt: T + 3, expiresAt: T + 999 }],
      registrations: { 'https://hub.fabric.pub': { key: HUB, first: T, last: T + 4, as } },
      builtInHubs: ['https://hub.fabric.pub'],
      hubs: ['*.example.org'],
      relay: 'https://hub.fabric.pub/',
      signers: [{ pubkey: '02' + '33'.repeat(32), name: 'GoonCitizen', scopes: ['passport'] }]
    });
    const hub = book.find((e) => e.id === HUB_X)!;
    assert.ok(hub, 'one row for the Hub key');
    assert.strictEqual(book[0], hub, 'the row with an open session comes first');
    assert.deepStrictEqual([...hub.kinds].sort(), ['hub', 'peer', 'relay', 'site']);
    assert.ok(hub.relay && hub.trustedHub && hub.builtInHub);
    assert.strictEqual(hub.name, 'Fabric Hub');
    assert.strictEqual(hub.sessions.length, 1);
    assert.deepStrictEqual(hub.presented.sort(), ['11'.repeat(32), '22'.repeat(32)]);
    assert.match(presentedWarning(hub) || '', /2 of your keys/);
    assert.deepStrictEqual(siteOriginsOf(hub), ['https://hub.fabric.pub']);

    const legacy = book.find((e) => e.id === 'web:https://legacy.example')!;
    assert.strictEqual(legacy.key, null);
    assert.deepStrictEqual(legacy.kinds, ['site']);
    assert.strictEqual(presentedWarning(legacy), null);
    assert.ok(book.find((e) => e.id === 'web:*.example.org')!.trustedHub);
    assert.deepStrictEqual(book.find((e) => e.signer)!.signer, { name: 'GoonCitizen', scopes: ['passport'] });
  });

  it('keeps a site key across later unsigned sign-ins and records what the site saw', function () {
    const once = withSiteSignIn({}, 'https://hub.fabric.pub', 'main', { key: HUB, account: 1, network: 'regtest', pubkey: MINE }, T);
    assert.deepStrictEqual(once['https://hub.fabric.pub'], { first: T, last: T, identity: 'main', key: HUB_X, account: 1, network: 'regtest', pubkey: MINE });
    const twice = withSiteSignIn(once, 'https://hub.fabric.pub', 'pairwise', {}, T + 1);
    assert.strictEqual(twice['https://hub.fabric.pub'].key, HUB_X);
    assert.strictEqual(twice['https://hub.fabric.pub'].first, T);
  });
});
