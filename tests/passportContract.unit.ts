'use strict';

import assert from 'assert';
import { classifyFabricFrame } from '../src/utils/fabricMessageKinds';
import { createFabricMessage, readFabricMessage } from '../src/utils/fabricPasteMessage';
import {
  DEFAULT_IDENTITY,
  accountRecord,
  adoptMessage,
  auditTrail,
  buildAliasFrame,
  createPassportContract,
  entryBody,
  frameId,
  hasMessage,
  linkPeer,
  listPeers,
  unlinkPeer,
  listMessages,
  passportContractAvailable,
  passportContractId,
  passportMasterInfo,
  readPassportContract,
  reconcileAccounts,
  recordCreatedMessage,
  registerAccount,
  removeMessage,
  setAccountAlias,
  verifyPassportContract
} from '../src/utils/passportContract';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../src/utils/loadFabricPassport');

const NOW = Date.UTC(2026, 11, 5);
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const NONCE = '00'.repeat(16);

function identityHex (master: string, pair: { account: number; network: string }): string {
  return core.accountKeys.deriveAccount(master, pair).identity.key.private.toString('hex');
}

function read (uri: string) {
  const r = readFabricMessage(uri);
  if (!r.ok) throw new Error(r.error);
  const kind = classifyFabricFrame(core.fabricUri.parseFabricUriBytes(uri).buffer, r.author, { now: NOW });
  return { r, kind };
}

function frameOf (uri: string) {
  return core.Message.fromBuffer(core.fabricUri.parseFabricUriBytes(uri).buffer);
}

describe('Passport contract (local Statechain)', function () {
  let master: string;

  before(function () {
    if (!passportContractAvailable()) this.skip();
    master = core.accountKeys.importSeed(PHRASE);
  });

  it('starts from a genesis that covers the master key and names account 0 as the identity', function () {
    const chain = createPassportContract(master, { now: NOW, nonce: NONCE });
    const info = passportMasterInfo(master);
    assert.strictEqual(info.fingerprint, '73c5da0a');
    assert.deepStrictEqual(chain.master, info);
    const genesis = chain.frames[0];
    assert.strictEqual(genesis.type, 'PassportContract');
    assert.strictEqual(chain.head, genesis.id);

    const def = entryBody(genesis) as any;
    assert.strictEqual(def.master.pubkey, info.pubkey);
    assert.strictEqual(def.identity.account, 0);
    assert.strictEqual(def.identity.network, 'mainnet');
    assert.strictEqual(def.identity.path, "m/7777'/7777'/0'/0/0");
    assert.strictEqual(passportContractId(def), chain.contract);

    // Signed by the default identity, never the root key.
    const msg = frameOf(genesis.uri);
    const identity = core.accountKeys.deriveAccount(master, DEFAULT_IDENTITY).identity.pubkey;
    assert.strictEqual(readFabricMessage(genesis.uri).ok && (readFabricMessage(genesis.uri) as any).author, identity.slice(2));
    assert.notStrictEqual(msg.author, info.pubkey.slice(2));

    assert.ok(accountRecord(chain, DEFAULT_IDENTITY));
    assert.deepStrictEqual(verifyPassportContract(chain, master), { ok: true, frames: 1, digest: genesis.digest });
  });

  it('registers accounts and nicknames them with gossip-ready P2P_PEER_ALIAS frames', function () {
    let chain = createPassportContract(master, { now: NOW, nonce: NONCE });
    const pair = { account: 1, network: 'regtest' };
    chain = registerAccount(chain, master, pair, NOW + 1);
    assert.throws(() => registerAccount(chain, master, pair, NOW + 2), /already registered/);
    chain = setAccountAlias(chain, master, pair, '  Field Ops  ', NOW + 3);
    const record = accountRecord(chain, pair);
    assert.ok(record && record.alias);
    assert.strictEqual(record!.alias!.name, 'Field Ops');

    // The alias frame is core's nickname message, signed by that account's identity.
    const alias = frameOf(record!.alias!.frame);
    assert.strictEqual(core.Message.canonicalTypeName(alias.toBuffer().readUInt32BE(72)), 'P2P_PEER_ALIAS');
    assert.strictEqual(alias.toBuffer().subarray(208).toString('utf8'), 'Field Ops');
    const aliasRead = readFabricMessage(record!.alias!.frame);
    assert.ok(aliasRead.ok && aliasRead.verified);
    assert.strictEqual(aliasRead.ok && aliasRead.author, record!.identity.slice(2));

    // Same name again is not a new entry; bad names are refused.
    assert.strictEqual(setAccountAlias(chain, master, pair, 'Field Ops', NOW + 4), chain);
    assert.throws(() => setAccountAlias(chain, master, pair, '{"x":1}'), /cannot start/);
    assert.throws(() => setAccountAlias(chain, master, pair, 'x'.repeat(65)), /64/);
    assert.throws(() => buildAliasFrame(master, pair, ''), /nickname/);

    // Entries chain by parent.
    const frames = chain.frames;
    for (let i = 1; i < frames.length; i++) {
      assert.strictEqual(frameOf(frames[i].uri).parent, frames[i - 1].id);
    }
    assert.deepStrictEqual(auditTrail(chain).map((f) => f.type), ['SET_ALIAS', 'REGISTER_ACCOUNT', 'PassportContract']);
    assert.ok(verifyPassportContract(chain, master).ok);
  });

  it('reconciles vault accounts: registers missing ones and records renames', function () {
    let chain = createPassportContract(master, { now: NOW, nonce: NONCE });
    const views = [
      { account: 0, network: 'mainnet', label: 'Eric' },
      { account: 1, network: 'mainnet', label: 'Account 1' },
      { account: 0, network: 'signet', label: '' }
    ];
    chain = reconcileAccounts(chain, master, views, NOW);
    assert.deepStrictEqual(chain.frames.map((f) => f.type), ['PassportContract', 'SET_ALIAS', 'REGISTER_ACCOUNT', 'REGISTER_ACCOUNT']);
    assert.strictEqual(reconcileAccounts(chain, master, views, NOW + 1), chain);
    chain = reconcileAccounts(chain, master, [{ account: 1, network: 'mainnet', label: 'Savings' }], NOW + 2);
    assert.strictEqual(accountRecord(chain, { account: 1, network: 'mainnet' })!.alias!.name, 'Savings');
    assert.ok(verifyPassportContract(chain, master).ok);
  });

  it('keeps the message audit trail: created, adopted, removed', function () {
    let chain = createPassportContract(master, { now: NOW, nonce: NONCE });
    const created = createFabricMessage('o7', identityHex(master, DEFAULT_IDENTITY), NOW);
    chain = recordCreatedMessage(chain, master, created, DEFAULT_IDENTITY, NOW + 1);
    assert.strictEqual(recordCreatedMessage(chain, master, created, DEFAULT_IDENTITY, NOW + 2), chain);

    const other = createFabricMessage('keep me', new core.Key().private.toString('hex'), NOW);
    const { r, kind } = read(other.uri);
    const first = adoptMessage(chain, master, r, kind, NOW + 3);
    assert.strictEqual(first.adopted, true);
    chain = first.chain;
    assert.ok(hasMessage(chain, frameId(other.uri)));
    assert.strictEqual(listMessages(chain)[0].title, 'keep me');
    assert.strictEqual(adoptMessage(chain, master, r, kind, NOW + 4).adopted, false);

    chain = removeMessage(chain, master, first.record.id, NOW + 5);
    assert.strictEqual(listMessages(chain).length, 0);
    assert.deepStrictEqual(auditTrail(chain).map((f) => f.type), ['REMOVE_MESSAGE', 'ADOPT_MESSAGE', 'CREATE_MESSAGE', 'PassportContract']);
    assert.strictEqual(auditTrail(chain)[0].subject, first.record.id);

    const body = entryBody(chain.frames[2]) as any;
    assert.strictEqual(body.type, 'ADOPT_MESSAGE');
    assert.strictEqual(body.contract, chain.contract);
    assert.strictEqual(body.basis, chain.frames[1].digest);
    assert.strictEqual(body.digest, chain.frames[2].digest);
    assert.strictEqual(body.message.author, r.author);

    const check = verifyPassportContract(chain, master);
    assert.ok(check.ok);
  });

  it('refuses to adopt unverified or expired messages', function () {
    const chain = createPassportContract(master, { now: NOW, nonce: NONCE });
    const msg = core.Message.fromVector(['ChatMessage', JSON.stringify({ object: { content: 'anon' } })]);
    const uri = core.fabricUri.encodeFabricUri(msg);
    const { r, kind } = read(uri);
    assert.throws(() => adoptMessage(chain, master, r, kind), /verified/);
    const ok = read(createFabricMessage('x', new core.Key().private.toString('hex')).uri);
    assert.throws(() => adoptMessage(chain, master, ok.r, { ...ok.kind, expired: true }), /expired/);
  });

  it('detects a dropped, reordered, or edited entry, and another master', function () {
    let chain = createPassportContract(master, { now: NOW, nonce: NONCE });
    chain = reconcileAccounts(chain, master, [
      { account: 1, network: 'mainnet', label: 'One' },
      { account: 2, network: 'mainnet', label: 'Two' }
    ], NOW);
    assert.ok(verifyPassportContract(chain, master).ok);

    const dropped = JSON.parse(JSON.stringify(chain));
    dropped.frames.splice(2, 1);
    const d = verifyPassportContract(dropped, master);
    assert.strictEqual(d.ok, false);

    const swapped = JSON.parse(JSON.stringify(chain));
    [swapped.frames[1], swapped.frames[2]] = [swapped.frames[2], swapped.frames[1]];
    assert.strictEqual(verifyPassportContract(swapped, master).ok, false);

    const edited = JSON.parse(JSON.stringify(chain));
    edited.state.content.accounts['mainnet:1'].cosigner = '02' + 'ab'.repeat(32);
    const e = verifyPassportContract(edited, master);
    assert.strictEqual(e.ok, false);
    assert.match((e as any).error, /stored state/);

    const otherMaster = core.accountKeys.importSeed(core.accountKeys.generateMnemonic(128));
    assert.strictEqual(verifyPassportContract(chain, otherMaster).ok, false);
    assert.throws(() => registerAccount(chain, otherMaster, { account: 5, network: 'mainnet' }), /another master/);
  });

  it('reads back from storage only for its own master', function () {
    const chain = createPassportContract(master, { now: NOW, nonce: NONCE });
    const stored = JSON.parse(JSON.stringify(chain));
    assert.ok(readPassportContract(stored, passportMasterInfo(master)));
    assert.strictEqual(readPassportContract(stored, { pubkey: '02' + 'ab'.repeat(32) }), null);
    assert.strictEqual(readPassportContract({ type: 'PassportStatechain' }), null);
    // A fresh nonce makes a different contract for the same seed.
    assert.notStrictEqual(createPassportContract(master, { now: NOW }).contract, chain.contract);
  });
  it('records each new peer link once, keyed by the peer key or the legacy-web origin, and replays', function () {
    let chain = createPassportContract(master, { now: NOW, nonce: NONCE });
    const hubKey = '02' + 'ab'.repeat(32);
    const mine = core.accountKeys.deriveAccount(master, DEFAULT_IDENTITY).identity.pubkey;
    const signIn = { key: hubKey, kind: 'site' as const, origin: 'https://hub.fabric.pub', account: 0, network: 'mainnet', identity: 'main' as const, pubkey: mine };
    chain = linkPeer(chain, master, signIn, NOW + 1);
    assert.strictEqual(linkPeer(chain, master, signIn, NOW + 2), chain, 'a repeated sign-in adds nothing');
    chain = linkPeer(chain, master, { ...signIn, kind: 'peer', identity: 'pairwise', pubkey: '03' + 'cd'.repeat(32) }, NOW + 3);
    chain = linkPeer(chain, master, { key: null, kind: 'site', origin: 'https://legacy.example', account: 0, network: 'mainnet', identity: 'pairwise', pubkey: null }, NOW + 4);
    const peers = listPeers(chain);
    assert.deepStrictEqual(peers.map((p) => p.id).sort(), ['ab'.repeat(32), 'web:https://legacy.example']);
    assert.strictEqual(Object.keys(peers.find((p) => p.key)!.links).length, 2);
    assert.match(auditTrail(chain)[0].summary, /Signed in to https:\/\/legacy\.example/);
    assert.strictEqual(auditTrail(chain)[0].peer, 'web:https://legacy.example');

    chain = unlinkPeer(chain, master, 'web:https://legacy.example', 'legacy.example', NOW + 5);
    assert.deepStrictEqual(listPeers(chain).map((p) => p.id), ['ab'.repeat(32)]);
    assert.strictEqual(unlinkPeer(chain, master, 'web:https://legacy.example'), chain);
    assert.match(auditTrail(chain)[0].summary, /Forgot legacy\.example/);
    const check = verifyPassportContract(chain, master);
    assert.ok(check.ok, check.ok ? '' : check.error);
  });
});
