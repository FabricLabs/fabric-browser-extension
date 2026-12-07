'use strict';

import assert from 'assert';
import {
  MAX_MESH_PEER_RECORDS,
  PassportMeshPeer,
  localContractSummary,
  readLocalContractSummary
} from '../src/fabric/passportMeshPeer';
import {
  DEFAULT_IDENTITY,
  buildAliasFrame,
  createPassportContract,
  passportContractAvailable,
  passportDigest,
  setAccountAlias
} from '../src/utils/passportContract';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../src/utils/loadFabricPassport');

const NOW = Date.UTC(2026, 11, 6);
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

function bytesOf (uri: string): Uint8Array {
  return new Uint8Array(core.fabricUri.parseFabricUriBytes(uri).buffer);
}

function hex (u8: Uint8Array): string {
  return Buffer.from(u8).toString('hex');
}

describe('Passport mesh peer (in-extension Fabric peer)', function () {
  let master: string;
  let other: string;

  before(function () {
    if (!passportContractAvailable()) this.skip();
    master = core.accountKeys.importSeed(PHRASE);
    other = core.accountKeys.importSeed(OTHER);
  });

  function namedChain (name: string) {
    const chain = createPassportContract(master, { now: NOW, nonce: '00'.repeat(16) });
    return setAccountAlias(chain, master, DEFAULT_IDENTITY, name, NOW + 1);
  }

  it('summarizes the contract without the contract itself', function () {
    const chain = namedChain('Field Ops');
    const summary = localContractSummary(chain, true);
    assert.strictEqual(summary.contract, chain.contract);
    assert.strictEqual(summary.digest, passportDigest(chain));
    assert.strictEqual(summary.clock, chain.state.clock);
    assert.strictEqual(summary.identity, chain.identity);
    assert.strictEqual(summary.alias && summary.alias.name, 'Field Ops');
    assert.strictEqual(summary.shareAlias, true);
    const wire = JSON.stringify(summary);
    assert.ok(!wire.includes(chain.master.pubkey), 'no master key');
    assert.ok(!('frames' in summary) && !('state' in summary), 'no chain');
    assert.deepStrictEqual(readLocalContractSummary(JSON.parse(wire)), summary);
    assert.strictEqual(readLocalContractSummary({ contract: '' }), null);
    assert.strictEqual(readLocalContractSummary(null), null);
  });

  it('greets a peer with the alias frame only when the user opts in', function () {
    const chain = namedChain('Field Ops');
    const peer = new PassportMeshPeer({ now: () => NOW });
    peer.setLocalContract(localContractSummary(chain, false));
    assert.deepStrictEqual(peer.connect('a'), []);
    assert.strictEqual(peer.status().sharingAlias, null);

    const turnedOn = peer.setLocalContract(localContractSummary(chain, true));
    assert.strictEqual(turnedOn.length, 1, 'connected peers get the frame when sharing turns on');
    const frame = chain.state.content.accounts!['mainnet:0'].alias!.frame;
    assert.strictEqual(hex(turnedOn[0]), hex(bytesOf(frame)));
    assert.strictEqual(peer.setLocalContract(localContractSummary(chain, true)).length, 0, 'not again for the same frame');
    assert.strictEqual(hex(peer.connect('b')[0]), hex(bytesOf(frame)));
    assert.strictEqual(peer.status().sharingAlias, 'Field Ops');

    const unnamed = createPassportContract(master, { now: NOW, nonce: '00'.repeat(16) });
    assert.deepStrictEqual(peer.setLocalContract(localContractSummary(unnamed, true)), []);
    assert.deepStrictEqual(peer.connect('c'), [], 'no nickname, nothing to share');
  });

  it('records a verified nickname from a peer, bound to its signer', function () {
    const peer = new PassportMeshPeer({ now: () => NOW });
    peer.connect('remote');
    const frame = buildAliasFrame(other, { account: 0, network: 'mainnet' }, 'Wingman');
    const got = peer.receive('remote', bytesOf(frame));
    assert.strictEqual(got.kind, 'alias');
    const author = core.accountKeys.deriveAccount(other, { account: 0, network: 'mainnet' }).identity.key.pubkey.slice(2);
    assert.deepStrictEqual(got, { kind: 'alias', peerId: 'remote', name: 'Wingman', author });
    assert.deepStrictEqual(peer.status().peers[0].alias, { name: 'Wingman', author, at: NOW });
  });

  it('ignores tampered, unsigned, other-type, and unknown-peer frames', function () {
    const peer = new PassportMeshPeer();
    peer.connect('remote');
    const good = bytesOf(buildAliasFrame(other, { account: 0, network: 'mainnet' }, 'Wingman'));

    const tampered = new Uint8Array(good);
    tampered[tampered.length - 1] ^= 1;
    assert.strictEqual(peer.receive('remote', tampered).kind, 'ignored');

    const unsigned = core.Message.fromVector(['P2P_PEER_ALIAS', 'Nobody']).toBuffer();
    assert.strictEqual(peer.receive('remote', new Uint8Array(unsigned)).kind, 'ignored');

    const chat = core.Message.fromVector(['P2P_CHAT_MESSAGE', JSON.stringify({ content: 'hi' })]);
    chat.signWithKey(core.accountKeys.deriveAccount(other, { account: 0, network: 'mainnet' }).identity.key);
    assert.deepStrictEqual(peer.receive('remote', new Uint8Array(chat.toBuffer())), { kind: 'ignored', reason: 'not an alias frame' });

    assert.strictEqual(peer.receive('stranger', good).kind, 'ignored');
    assert.strictEqual(peer.receive('remote', new Uint8Array([1, 2, 3])).kind, 'ignored');
    assert.strictEqual(peer.status().peers[0].alias, null);
  });

  it('forgets peers on disconnect and keeps a bounded record', function () {
    const peer = new PassportMeshPeer();
    for (let i = 0; i < MAX_MESH_PEER_RECORDS + 3; i++) peer.connect(`p${i}`);
    assert.strictEqual(peer.status().peers.length, MAX_MESH_PEER_RECORDS);
    peer.disconnect(`p${MAX_MESH_PEER_RECORDS}`);
    assert.strictEqual(peer.status().peers.length, MAX_MESH_PEER_RECORDS - 1);
    assert.strictEqual(peer.status().transport, 'webrtc');
    assert.strictEqual(peer.status().contract, null);
  });
});
