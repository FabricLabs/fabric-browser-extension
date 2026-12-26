'use strict';

import assert from 'assert';
import { buildPeerBook } from '../src/utils/peerBook';
import { ALL_IDENTITIES, UNATTRIBUTED, filterPeers, identityOptions, isWebOrigin, peerSites, siteHost } from '../src/utils/linkedSites';

const HUB = '02' + 'ab'.repeat(32);
const HUB_X = 'ab'.repeat(32);
const MINE = '03' + '11'.repeat(32);
const PAIR = '03' + '22'.repeat(32);
const T = Date.UTC(2026, 11, 6);

describe('linkedSites', function () {
  const book = buildPeerBook({
    sites: {
      'https://hub.fabric.pub': { first: T, last: T + 5, identity: 'main', key: HUB_X, account: 0, network: 'mainnet', pubkey: MINE },
      'https://shop.example': { first: T, last: T + 2, identity: 'pairwise', account: 1, network: 'mainnet', pubkey: PAIR },
      'https://old.example': { first: T, last: T + 1, identity: 'pairwise' },
      'https://far.example': { first: T, last: T + 3, identity: 'main', account: 4, network: 'testnet', pubkey: MINE }
    },
    peers: { [HUB]: { first: T + 2, last: T + 6, name: 'Fabric Hub', origins: ['https://app.example'], as: { account: 0, network: 'mainnet', identity: 'pairwise', pubkey: PAIR } } },
    sessions: [{ sessionId: 's1', origin: 'https://app.example', peer: HUB, transport: 'ws', base: 'https://hub.fabric.pub', identity: PAIR, network: 'mainnet', disclosed: [], issuedAt: T + 6, expiresAt: T + 999 }],
    builtInHubs: ['https://hub.fabric.pub'],
    hubs: ['*.example.org'],
    relay: 'https://hub.fabric.pub/'
  });
  const identities = [
    { account: 0, network: 'mainnet', name: 'Main' },
    { account: 1, network: 'mainnet', name: 'Shopping' },
    { account: 2, network: 'mainnet', name: 'Empty' }
  ];

  it('lists the sites under each key with the identity each one saw', function () {
    const hub = book.find((e) => e.key === HUB_X)!;
    const sites = peerSites(hub);
    assert.deepStrictEqual(sites.map((s) => s.host), ['app.example', 'hub.fabric.pub'], 'open session first');
    assert.strictEqual(sites[0].sessions, 1);
    assert.deepStrictEqual(sites[0].via, ['peer']);
    assert.strictEqual(sites[0].identityId, '0:mainnet');
    assert.strictEqual(sites[1].identity, 'main');
    assert.ok(!sites.some((s) => s.origin.includes('*')), 'no Hub patterns');
    assert.ok(sites.every((s) => isWebOrigin(s.origin)));
  });

  it('offers every loaded identity, then any other a row saw, with counts', function () {
    const { options, unattributed } = identityOptions(book, identities);
    assert.deepStrictEqual(options.map((o) => o.id), ['0:mainnet', '1:mainnet', '2:mainnet', '4:testnet']);
    assert.strictEqual(options[0].label, 'Main');
    assert.strictEqual(options[0].count, 1);
    assert.strictEqual(options[2].count, 0, 'a loaded identity with no rows is still offered');
    assert.strictEqual(options[3].loaded, false);
    assert.strictEqual(options[3].label, 'Account #4');
    assert.strictEqual(unattributed, 1);
  });

  it('filters rows by identity and by every search word', function () {
    assert.strictEqual(filterPeers(book).length, book.length);
    assert.deepStrictEqual(filterPeers(book, { identity: '1:mainnet' }).map((e) => e.origins[0]), ['https://shop.example']);
    assert.deepStrictEqual(filterPeers(book, { identity: UNATTRIBUTED }).map((e) => e.origins[0]), ['https://old.example']);
    assert.deepStrictEqual(filterPeers(book, { identity: '2:mainnet' }), []);
    assert.deepStrictEqual(filterPeers(book, { query: 'APP example' }).map((e) => e.key), [HUB_X]);
    assert.deepStrictEqual(filterPeers(book, { query: HUB_X.slice(0, 10) }).map((e) => e.key), [HUB_X], 'by key');
    assert.deepStrictEqual(filterPeers(book, { identity: '0:mainnet', query: 'shop' }), []);
    assert.strictEqual(ALL_IDENTITIES, 'all');
  });

  it('puts a mesh peer on its key row, connected now', function () {
    const mesh = buildPeerBook({
      peers: { [HUB]: { first: T, last: T, name: null, origins: ['https://app.example'] } },
      mesh: [{ pubkey: HUB_X, connectedAt: T + 50, alias: 'Wingman' }, { pubkey: '33'.repeat(32), connectedAt: T + 60, alias: null }]
    });
    assert.strictEqual(mesh.length, 2);
    const row = mesh.find((e) => e.key === HUB_X)!;
    assert.deepStrictEqual(row.mesh, { connectedAt: T + 50, alias: 'Wingman' });
    assert.ok(row.kinds.includes('mesh'));
    assert.strictEqual(row.name, 'Wingman');
    assert.deepStrictEqual(filterPeers(mesh, { query: 'wingman' }).map((e) => e.key), [HUB_X]);
    assert.strictEqual(siteHost('https://a.example:8443'), 'a.example:8443');
  });
});
