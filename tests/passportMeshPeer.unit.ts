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
import { MESH_KEY_PATH, deriveMeshKey, readMeshKeyMaterial } from '../src/fabric/meshKey';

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

  function fp (): string {
    return `sha-256:${require('crypto').randomBytes(32).toString('hex')}`;
  }

  /** Two Passports with their own mesh keys on one channel; returns both after the handshake. */
  function connected (aChain: any = null, bChain: any = null, share = false) {
    const a = new PassportMeshPeer({ now: () => Date.now() });
    const b = new PassportMeshPeer({ now: () => Date.now() });
    a.setMeshKey(deriveMeshKey(master));
    b.setMeshKey(deriveMeshKey(other));
    if (aChain) a.setLocalContract(localContractSummary(aChain, share));
    if (bChain) b.setLocalContract(localContractSummary(bChain, share));
    const aFp = fp();
    const bFp = fp();
    const aOffer = a.open('to-b', { localFingerprint: aFp, remoteFingerprint: bFp });
    const bOffer = b.open('to-a', { localFingerprint: bFp, remoteFingerprint: aFp });
    const aStep = a.receive('to-b', bOffer[0]) as any;
    const bStep = b.receive('to-a', aOffer[0]) as any;
    assert.strictEqual(aStep.kind, 'handshake');
    const aDone = a.receive('to-b', bStep.send[0]) as any;
    const bDone = b.receive('to-a', aStep.send[0]) as any;
    return { a, b, aDone, bDone, aFp, bFp };
  }

  it('derives one stable mesh key apart from the account identity', function () {
    const key = deriveMeshKey(master);
    assert.strictEqual(MESH_KEY_PATH, "m/7777'/7777'/0'/2/0");
    assert.deepStrictEqual(deriveMeshKey(master), key);
    assert.notStrictEqual(key.pubkey, core.accountKeys.deriveAccount(master, { account: 0, network: 'mainnet' }).identity.pubkey);
    assert.strictEqual(key.id, key.pubkey.slice(2));
    assert.deepStrictEqual(readMeshKeyMaterial(JSON.parse(JSON.stringify(key))), key);
    assert.strictEqual(readMeshKeyMaterial({ privateKeyHex: 'zz' }), null);
  });

  it('knows a peer only by the key that signed its handshake', function () {
    const { a, b, aDone, bDone } = connected();
    const aId = deriveMeshKey(master).id;
    const bId = deriveMeshKey(other).id;
    assert.strictEqual(aDone.established, bId);
    assert.strictEqual(bDone.established, aId);
    assert.strictEqual(a.peerOn('to-b'), bId);
    assert.deepStrictEqual(a.status().peers.map((p) => [p.pubkey, p.channel]), [[bId, 'to-b']]);
    assert.strictEqual(a.status().meshKey, aId);
    assert.strictEqual(a.status().pending, 0);
    void b;
  });

  it('drops frames before the handshake, and refuses a relayed or mismatched one', function () {
    const a = new PassportMeshPeer();
    const b = new PassportMeshPeer();
    a.setMeshKey(deriveMeshKey(master));
    b.setMeshKey(deriveMeshKey(other));
    assert.deepStrictEqual(a.open('x', null), [], 'no fingerprints, no session');
    const alias = bytesOf(buildAliasFrame(other, { account: 0, network: 'mainnet' }, 'Wingman'));
    a.open('to-b', { localFingerprint: fp(), remoteFingerprint: fp() });
    assert.deepStrictEqual(a.receive('to-b', alias), { kind: 'ignored', reason: 'handshake not finished' });
    // b's offer names other fingerprints: bridged in from another connection.
    const bOffer = b.open('to-a', { localFingerprint: fp(), remoteFingerprint: fp() });
    const got = a.receive('to-b', bOffer[0]);
    assert.strictEqual(got.kind, 'refused');
    assert.match((got as any).reason, /channel binding/);
    assert.strictEqual(a.status().peers.length, 0);

    // A channel the Hub lists under a key must be signed by that key.
    const aFp = fp();
    const bFp = fp();
    const offer = a.open(deriveMeshKey(master).id, { localFingerprint: aFp, remoteFingerprint: bFp });
    const c = new PassportMeshPeer();
    c.setMeshKey(deriveMeshKey(other));
    const cOffer = c.open('to-a', { localFingerprint: bFp, remoteFingerprint: aFp });
    const aStep = a.receive(deriveMeshKey(master).id, cOffer[0]) as any;
    const cStep = c.receive('to-a', offer[0]) as any;
    const done = a.receive(deriveMeshKey(master).id, cStep.send[0]);
    assert.strictEqual(done.kind, 'refused');
    void aStep;
  });

  it('runs no session while locked', function () {
    const peer = new PassportMeshPeer();
    assert.deepStrictEqual(peer.open('a', { localFingerprint: fp(), remoteFingerprint: fp() }), []);
    assert.strictEqual(peer.status().meshKey, null);
  });

  it('greets a peer with the alias frame only when the user opts in', function () {
    const chain = namedChain('Field Ops');
    const quiet = connected(chain, null, false);
    assert.strictEqual(quiet.aDone.send.length, 0, 'no alias without opting in');
    assert.strictEqual(quiet.a.status().sharingAlias, null);

    const turnedOn = quiet.a.setLocalContract(localContractSummary(chain, true));
    assert.strictEqual(turnedOn.length, 1, 'connected peers get the frame when sharing turns on');
    const frame = chain.state.content.accounts!['mainnet:0'].alias!.frame;
    assert.strictEqual(hex(turnedOn[0]), hex(bytesOf(frame)));
    assert.strictEqual(quiet.a.setLocalContract(localContractSummary(chain, true)).length, 0, 'not again for the same frame');

    const sharing = connected(chain, null, true);
    assert.strictEqual(hex(sharing.aDone.send[sharing.aDone.send.length - 1]), hex(bytesOf(frame)), 'sent once the session is up');
    assert.strictEqual(sharing.a.status().sharingAlias, 'Field Ops');

    const unnamed = createPassportContract(master, { now: NOW, nonce: '00'.repeat(16) });
    const plain = connected(unnamed, null, true);
    assert.strictEqual(plain.aDone.send.length, 0, 'no nickname, nothing to share');
  });

  it('records a verified nickname from an established peer, bound to its signer', function () {
    const { a } = connected();
    const frame = buildAliasFrame(other, { account: 0, network: 'mainnet' }, 'Wingman');
    const got = a.receive('to-b', bytesOf(frame));
    const author = core.accountKeys.deriveAccount(other, { account: 0, network: 'mainnet' }).identity.key.pubkey.slice(2);
    const bId = deriveMeshKey(other).id;
    assert.deepStrictEqual(got, { kind: 'alias', pubkey: bId, name: 'Wingman', author });
    assert.strictEqual(a.status().peers[0].alias!.name, 'Wingman');
  });

  it('ignores tampered and unsigned aliases, and passes other frames on', function () {
    const { a } = connected();
    const good = bytesOf(buildAliasFrame(other, { account: 0, network: 'mainnet' }, 'Wingman'));
    const tampered = new Uint8Array(good);
    tampered[tampered.length - 1] ^= 1;
    assert.strictEqual(a.receive('to-b', tampered).kind, 'ignored');
    const unsigned = core.Message.fromVector(['P2P_PEER_ALIAS', 'Nobody']).toBuffer();
    assert.strictEqual(a.receive('to-b', new Uint8Array(unsigned)).kind, 'ignored');
    const chat = core.Message.fromVector(['P2P_CHAT_MESSAGE', JSON.stringify({ content: 'hi' })]);
    chat.signWithKey(core.accountKeys.deriveAccount(other, { account: 0, network: 'mainnet' }).identity.key);
    assert.deepStrictEqual(a.receive('to-b', new Uint8Array(chat.toBuffer())), { kind: 'frame', pubkey: deriveMeshKey(other).id });
    assert.strictEqual(a.receive('stranger', good).kind, 'ignored');
    assert.strictEqual(a.status().peers[0].alias, null);
  });

  it('forgets a peer when its channel closes and every peer on lock', function () {
    const { a } = connected();
    a.closeChannel('to-b');
    assert.strictEqual(a.status().peers.length, 0);
    const again = connected();
    again.a.setMeshKey(null);
    assert.strictEqual(again.a.status().peers.length, 0);
    assert.strictEqual(again.a.status().transport, 'webrtc');
    assert.strictEqual(MAX_MESH_PEER_RECORDS, 32);
  });
});
