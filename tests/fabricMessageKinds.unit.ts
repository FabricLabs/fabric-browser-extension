'use strict';

import assert from 'assert';
import { classifyFabricFrame } from '../src/utils/fabricMessageKinds';
import { createFabricMessage, readFabricMessage } from '../src/utils/fabricPasteMessage';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../src/utils/loadFabricPassport');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const fcore = require('../src/utils/loadFabricFederation');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const invites = require('@fabric/http/functions/federationContractInvite');

const NOW = Date.UTC(2026, 11, 5);
const priv = (k: any) => k.private.toString('hex');
const pub = (k: any) => k.public.encodeCompressed('hex');

function signed (msg: any, key: any): string {
  msg.signWithKey(key);
  return core.fabricUri.encodeFabricUri(msg);
}

function classify (uri: string) {
  const read = readFabricMessage(uri);
  assert.ok(read.ok, read.ok ? '' : read.error);
  if (!read.ok) throw new Error('unreadable');
  const buffer = core.fabricUri.parseFabricUriBytes(uri).buffer;
  return { read, kind: classifyFabricFrame(buffer, read.author, { now: NOW }) };
}

function groupDefinition () {
  return {
    name: 'GoonCitizenGroup',
    groupId: 'g-ironclad',
    proposedPolicy: { validators: ['02' + 'ab'.repeat(32), '03' + 'cd'.repeat(32)], threshold: 2 },
    meta: { name: 'Ironclad Haulers', visibility: 'private' }
  };
}

describe('fabricMessageKinds', function () {
  before(function () {
    if (!core.Message) this.skip();
  });

  it('reads a GoonCitizen GroupOffer (typed-field CONTRACT_MESSAGE)', function () {
    const k = new core.Key();
    const offer = {
      kind: 'GroupOffer',
      offerId: 'aa'.repeat(16),
      groupId: 'g-ironclad',
      contractId: 'ff'.repeat(32),
      definition: groupDefinition(),
      meta: { name: 'Ironclad Haulers', visibility: 'private' },
      note: 'come haul with us',
      offeredAt: new Date(NOW - 1000).toISOString(),
      expiresAt: new Date(NOW + 86400000).toISOString(),
      offeredBy: pub(k)
    };
    const msg = core.Message.fromLegacyBody('CONTRACT_MESSAGE', {
      contract: offer.contractId,
      type: 'GroupShare',
      actor: { publicKey: pub(k), id: pub(k) },
      object: offer
    });
    const { read, kind } = classify(signed(msg, k));
    assert.strictEqual(read.verified, true);
    assert.strictEqual(read.type, 'CONTRACT_MESSAGE');
    // The typed-field body reads back as its JSON shape.
    assert.strictEqual((read.body as any).type, 'GroupShare');
    assert.strictEqual(kind.kind, 'GroupOffer');
    assert.strictEqual(kind.title, 'Ironclad Haulers');
    assert.strictEqual(kind.expired, false);
    assert.deepStrictEqual(kind.warnings, []);
    assert.ok(kind.rows.some((r) => r.label === 'Signers' && r.value === '2 of 2 signers'));
  });

  it('warns when a GroupOffer names another sender than its signer', function () {
    const k = new core.Key();
    const msg = core.Message.fromLegacyBody('CONTRACT_MESSAGE', {
      contract: 'ff'.repeat(32),
      type: 'GroupShare',
      actor: { publicKey: pub(k) },
      object: { kind: 'GroupOffer', groupId: 'g', definition: groupDefinition(), offeredBy: pub(new core.Key()) }
    });
    const { kind } = classify(signed(msg, k));
    assert.strictEqual(kind.kind, 'GroupOffer');
    assert.ok(kind.warnings.some((w) => /signed by someone else/.test(w)));
  });

  it('reads a private-group join invite and flags an expired one', function () {
    const k = new core.Key();
    const invitee = new core.Key();
    const doc = invites.buildFederationContractInvite({
      inviteId: 'inv-1',
      contractId: 'ee'.repeat(32),
      groupId: 'g-ironclad',
      groupName: 'Ironclad Haulers',
      inviteePubkey: pub(invitee),
      invitedAt: NOW - 1000,
      expiresAt: NOW + 3600000
    });
    const msg = core.Message.fromLegacyBody('CONTRACT_MESSAGE', { contract: doc.contractId, type: 'FederationContractInvite', object: doc });
    const { kind } = classify(signed(msg, k));
    assert.strictEqual(kind.kind, 'GroupInvite');
    assert.strictEqual(kind.title, 'Ironclad Haulers');
    assert.deepStrictEqual(kind.invitees, [pub(invitee).slice(2)]);

    const old = invites.buildFederationContractInvite({ inviteId: 'inv-2', groupName: 'Old', invitedAt: NOW - 10, expiresAt: NOW - 1 });
    const oldMsg = core.Message.fromLegacyBody('CONTRACT_MESSAGE', { contract: 'ee'.repeat(32), type: 'FederationContractInvite', object: old });
    const { kind: oldKind } = classify(signed(oldMsg, k));
    assert.strictEqual(oldKind.expired, true);
  });

  it('reads a GoonCitizen group (CONTRACT_PUBLISH)', function () {
    const k = new core.Key();
    const { kind } = classify(signed(core.Message.fromLegacyBody('CONTRACT_PUBLISH', groupDefinition()), k));
    assert.strictEqual(kind.kind, 'GroupPublish');
    assert.strictEqual(kind.title, 'Ironclad Haulers');
  });

  it('reads and verifies a multi-sig wallet invitation', function () {
    if (!fcore.Federation) this.skip();
    const publisher = new core.Key();
    const other = new core.Key();
    const descriptor = fcore.Federation.buildDescriptor({
      validators: [pub(publisher), pub(other)],
      threshold: 2,
      network: 'regtest',
      publisher: pub(publisher)
    });
    const body = fcore.Federation.inviteMessage({ descriptor, name: 'Crew treasury', members: [{ pubkey: pub(other), alias: 'Rook' }] });
    const uri = signed(core.Message.fromVector(['CONTRACT_MESSAGE', JSON.stringify(body)]), publisher);
    const { kind } = classify(uri);
    assert.strictEqual(kind.kind, 'FederationInvite');
    assert.strictEqual(kind.title, 'Crew treasury');
    assert.deepStrictEqual(kind.warnings, []);
    assert.ok(kind.federation && kind.federation.vaultAddress);
    assert.strictEqual(kind.federation && kind.federation.threshold, 2);
    assert.ok(kind.invitees.includes(pub(other).slice(2)));

    // The same invite signed by a non-publisher does not verify.
    const forged = signed(core.Message.fromVector(['CONTRACT_MESSAGE', JSON.stringify(body)]), other);
    const { kind: bad } = classify(forged);
    assert.strictEqual(bad.kind, 'FederationInvite');
    assert.ok(bad.warnings.some((w) => /not signed by its publisher/.test(w)));
  });

  it('reads Create Message text', function () {
    const created = createFabricMessage('o7\nsecond line', priv(new core.Key()));
    const { kind } = classify(created.uri);
    assert.strictEqual(kind.kind, 'Text');
    assert.strictEqual(kind.title, 'o7');
  });

  it('reads a core nickname (P2P_PEER_ALIAS)', function () {
    const key = new core.Key();
    const msg = core.Message.fromVector(['P2P_PEER_ALIAS', 'Field Ops']);
    const { read, kind } = classify(signed(msg, key));
    assert.ok(read.ok && read.verified);
    assert.strictEqual(kind.kind, 'Nickname');
    assert.strictEqual(kind.title, 'Field Ops');
    assert.deepStrictEqual(kind.warnings, []);
    assert.ok(kind.rows.some((r) => r.label === 'Belongs to' && r.value === pub(key).slice(2)));
  });
});
