'use strict';

import assert from 'assert';
import {
  DEFAULT_LIGHT_CLIENT_NODES,
  checkAgreement,
  checkHeaderChain,
  checkHeaderWork,
  checkMerkleProof,
  checkNodeTip,
  lightClientNetworksFor,
  normalizeLightClientNodes,
  parseHeader,
  readLightClientNode,
  targetFromBits,
  verifyTransactionInclusion,
  verifyWithLightClients,
  type FetchLike
} from '../src/utils/spvClient';

// Mainnet blocks 899999 and 900000 (from a public Esplora server; checked here, not trusted).
const H899999 = '00c0012032ee0a926dc85932aa47409245df1780c68d5a50115101000000000000000000d2f7e6438d1671ba7034643d71c285e5ef239b45fa6f7a4675a792a0ebec38a15d7e426874370217b17b011a';
const H900000 = '00a0ab20247d4d9f582f9750344cdf62c46d81d046be960340960100000000000000000070f96945530651135839d8adc3f40e595118ec74c7ad81a3d17bb022e554fb0c937f4268743702177ad05f92';
const HASH900000 = '000000000000000000010538edbfd2d5b809a33dd83f284aeea41c6d0d96968a';
const TX = 'dc7f4e010924aeccbb18df9d181c5ebd955582908dd6608e0210db718223f365';
const PROOF = {
  block_height: 900000,
  pos: 5,
  merkle: [
    '3ac10148b1756311acd1e2a7d9b9de186478b99a2d067affe52e72c9b3277963',
    'f33eed33207c7d9217399f24b8cde48040c9583696d0c9e29da607d7450c4bc2',
    'adab11d218db0bdb0a6e4c6356fa153b18546f81b2adbc50eec8f0a4ac8fb2bc',
    'd75facfa70da0f93467c9c0ad77e7f5748131725856961103a537b4ba35bf91e',
    'becc837a0204ee398027e39194ac1750a86d1ecbf23716571cde84ab5e0aecbd',
    'fe2049d253c98a6de365ae0cb4c57bcf6734609f1d7159e7cc77031a6524240b',
    'dc007e11f1d971c90c8a8e995ea1ff9aaa12e8363ba9dc009792ac998da9ba9e',
    '80b9e2e85affc3546573ab54080a5edca176b8867dc025a719fcfde2748bda80',
    'a3bbdc2bd0c2282bd6af075d4b00449b406b8baf805a89d8c4bb8dfbc03c0081',
    '4ceb12d8a6bdcba69f9274e7ef5f74ce1a8d87162cfa9533104f75e4c1b703ea',
    '9f7f0bd2baee0d9d315dc27d3ae85881fb2e8ae36a1cf733d98196c7e94d31fb'
  ]
};
// Mainnet genesis: real work, but difficulty 1.
const GENESIS = '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c';

/** A fake Esplora server over a map of path → body. */
function server (routes: Record<string, unknown>): FetchLike {
  return async (url: string) => {
    const path = url.replace(/^https:\/\/[^/]+\/api/, '');
    if (!(path in routes)) return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
    const body = routes[path];
    return { ok: true, status: 200, text: async () => String(typeof body === 'string' ? body : JSON.stringify(body)), json: async () => body };
  };
}

describe('SPV light client checks', function () {
  it('reads headers and compact targets', function () {
    const header = parseHeader(H900000);
    assert.strictEqual(header.hash, HASH900000);
    assert.strictEqual(header.previous, parseHeader(H899999).hash);
    assert.strictEqual(targetFromBits(0x1d00ffff), BigInt('0x00000000ffff0000000000000000000000000000000000000000000000000000'));
    assert.throws(() => parseHeader('00'), /80 bytes/);
  });

  it('checks work against the header and the network floor', function () {
    assert.strictEqual(checkHeaderWork(H900000, 'mainnet', HASH900000).ok, true);
    assert.match((checkHeaderWork(H900000, 'mainnet', '00'.repeat(32)) as any).error, /does not hash/);
    const genesis = checkHeaderWork(GENESIS, 'mainnet');
    assert.match((genesis as any).error, /below the mainnet floor/, 'a difficulty-1 header is not mainnet work');
    assert.strictEqual(checkHeaderWork(GENESIS, 'testnet').ok, true, 'real work, allowed on a test network');
    const forged = Buffer.from(H900000, 'hex');
    forged[76] ^= 1; // nonce
    assert.match((checkHeaderWork(forged.toString('hex'), 'mainnet') as any).error, /does not meet its target/);
  });

  it('links a header chain', function () {
    assert.strictEqual(checkHeaderChain([H899999, H900000], 'mainnet').ok, true);
    assert.match((checkHeaderChain([H900000, H899999], 'mainnet') as any).error, /do not link/);
  });

  it('proves a transaction is in a block from its Merkle branch', function () {
    const root = parseHeader(H900000).merkleRoot;
    assert.strictEqual(checkMerkleProof(TX, PROOF, root), true);
    assert.strictEqual(checkMerkleProof(TX, { ...PROOF, pos: 4 }, root), false);
    assert.strictEqual(checkMerkleProof('00'.repeat(32), PROOF, root), false);
  });

  it('verifies a tip and an inclusion against a server without trusting it', async function () {
    const node = DEFAULT_LIGHT_CLIENT_NODES[0];
    const honest = server({
      '/blocks/tip/hash': HASH900000,
      '/blocks/tip/height': '900000',
      [`/block/${HASH900000}/header`]: H900000,
      [`/tx/${TX}/merkle-proof`]: PROOF,
      '/block-height/900000': HASH900000
    });
    assert.deepStrictEqual((await checkNodeTip(node, honest)).height, 900000);
    assert.strictEqual((await verifyTransactionInclusion(node, TX, honest)).ok, true);

    // A lying server: a proof for another position, or a header that isn't the block.
    const lying = server({
      [`/tx/${TX}/merkle-proof`]: { ...PROOF, pos: 6 },
      '/block-height/900000': HASH900000,
      [`/block/${HASH900000}/header`]: H900000
    });
    assert.match(String((await verifyTransactionInclusion(node, TX, lying)).error), /Merkle proof/);
    const swapped = server({ '/blocks/tip/hash': HASH900000, '/blocks/tip/height': '900000', [`/block/${HASH900000}/header`]: H899999 });
    assert.strictEqual((await checkNodeTip(node, swapped)).ok, false);
  });

  it('compares tips across operators', async function () {
    const honest = server({ '/blocks/tip/hash': HASH900000, '/blocks/tip/height': '900000', [`/block/${HASH900000}/header`]: H900000 });
    const report = await checkAgreement(DEFAULT_LIGHT_CLIENT_NODES, 'mainnet', honest);
    assert.strictEqual(report.reports.length, 2);
    assert.strictEqual(report.operators, 2);
    assert.strictEqual(report.agree, true);
  });

  it('keeps a stable default set and reads stored nodes', function () {
    const networks = new Set(DEFAULT_LIGHT_CLIENT_NODES.map((n) => n.network));
    assert.deepStrictEqual([...networks].sort(), ['mainnet', 'signet', 'testnet', 'testnet4']);
    const mainnetOperators = new Set(DEFAULT_LIGHT_CLIENT_NODES.filter((n) => n.network === 'mainnet').map((n) => n.operator));
    assert.strictEqual(mainnetOperators.size, 2, 'two operators on mainnet');
    assert.ok(DEFAULT_LIGHT_CLIENT_NODES.every((n) => n.url.startsWith('https://')));
    assert.strictEqual(normalizeLightClientNodes(undefined).length, DEFAULT_LIGHT_CLIENT_NODES.length);
    assert.deepStrictEqual(normalizeLightClientNodes([]), [], 'a saved empty list stays empty');
    assert.strictEqual(readLightClientNode({ id: 'x', url: 'http://evil.example/api', network: 'mainnet' }), null, 'plain HTTP only on loopback');
    assert.strictEqual(readLightClientNode({ id: 'x', url: 'http://127.0.0.1:3002/api/', network: 'signet' })!.url, 'http://127.0.0.1:3002/api');
    assert.strictEqual(readLightClientNode({ id: 'x', url: 'https://a.example', network: 'regtest' }), null);
  });

  it('maps chain names to light client networks and checks a transaction against the first server that proves it', async function () {
    assert.deepStrictEqual(lightClientNetworksFor('main'), ['mainnet']);
    assert.deepStrictEqual(lightClientNetworksFor('test'), ['testnet', 'testnet4']);
    assert.deepStrictEqual(lightClientNetworksFor('regtest'), []);
    const routes: Record<string, unknown> = {
      [`/tx/${TX}/merkle-proof`]: PROOF,
      '/block-height/900000': HASH900000,
      [`/block/${HASH900000}/header`]: H900000
    };
    let calls = 0;
    const flaky: FetchLike = async (url) => {
      calls += 1;
      if (url.startsWith('https://mempool.space')) return { ok: false, status: 503, text: async () => '', json: async () => ({}) };
      return server(routes)(url);
    };
    const result = await verifyWithLightClients(DEFAULT_LIGHT_CLIENT_NODES, 'main', TX, flaky);
    assert.deepStrictEqual([result.ok, result.height, result.server], [true, 900000, 'blockstream.info']);
    assert.ok(calls > 1);
    assert.match(String((await verifyWithLightClients(DEFAULT_LIGHT_CLIENT_NODES, 'regtest', TX, flaky)).error), /No light client servers/);
  });
});
