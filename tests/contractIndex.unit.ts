'use strict';

import assert from 'assert';
import { buildContractIndex, fetchContractName, filterContracts, messageContractRefs } from '../src/utils/contractIndex';

const GOON = 'aa'.repeat(32);
const SENSE = 'bb'.repeat(32);
const FED = 'cc'.repeat(32);
const PASSPORT = 'dd'.repeat(32);

function message (id: string, title: string, adoptedAt: string): any {
  return { id, uri: 'fabric:x', kind: 'Generic', label: 'Fabric message', title, type: 'CONTRACT_MESSAGE', author: null, hash: id, created: null, adoptedAt };
}

function federationState (status: 'invited' | 'accepted' | 'declined'): any {
  return {
    type: 'PassportFederations',
    version: 1,
    pubkey: 'ee'.repeat(32),
    hubBase: 'https://hub.fabric.pub',
    cursor: 0,
    records: {
      [FED]: {
        id: FED,
        name: 'Crew vault',
        descriptor: { validators: ['a', 'b', 'c'], threshold: 2, network: 'regtest' },
        vaultAddress: 'bcrt1qvault',
        publisher: '02' + 'ab'.repeat(32),
        members: [],
        status,
        responses: {},
        withdrawals: { w1: { status: 'pending' }, w2: { status: 'broadcast' } },
        createdAt: Date.parse('2026-11-01T00:00:00Z'),
        updatedAt: Date.parse('2026-11-02T00:00:00Z')
      }
    }
  };
}

describe('contractIndex', function () {
  it('reads the contract or federation a message body names', function () {
    assert.deepStrictEqual(messageContractRefs({ contract: GOON, type: 'GroupShare', object: { contractId: GOON } }, 'CONTRACT_MESSAGE'),
      { contractId: GOON, federationId: null, name: null });
    assert.strictEqual(messageContractRefs({ type: 'FederationInvite', federationId: FED }).federationId, FED);
    assert.deepStrictEqual(messageContractRefs({ id: SENSE, name: 'Sensemaker' }, 'CONTRACT_PUBLISH'),
      { contractId: SENSE, federationId: null, name: 'Sensemaker' });
    assert.strictEqual(messageContractRefs({ contract: 'not an id' }).contractId, null);
    assert.strictEqual(messageContractRefs(null).contractId, null);
  });

  it('lists the Passport contract first, then federations and applications, latest first', function () {
    const entries = buildContractIndex({
      passport: { id: PASSPORT, frames: 4, digest: '00', messages: [], created: [] },
      messages: [
        { record: message('m1', 'Ironclad Haulers', '2026-12-01T00:00:00Z'), refs: { contractId: GOON, federationId: null, name: null } },
        { record: message('m2', 'Join us', '2026-12-03T00:00:00Z'), refs: { contractId: GOON, federationId: null, name: null } },
        { record: message('m3', 'Sensemaker', '2026-11-20T00:00:00Z'), refs: { contractId: SENSE, federationId: null, name: 'Sensemaker' } },
        { record: message('m4', 'Wallet invite', '2026-11-03T00:00:00Z'), refs: { contractId: null, federationId: FED, name: null } },
        { record: message('m5', 'Plain text', '2026-12-05T00:00:00Z'), refs: { contractId: null, federationId: null, name: null } },
        { record: message('m6', 'Own', '2026-12-05T00:00:00Z'), refs: { contractId: PASSPORT, federationId: null, name: null } }
      ],
      federations: [federationState('accepted')],
      names: { [GOON]: 'GoonCitizen' }
    });
    assert.deepStrictEqual(entries.map((e) => [e.kind, e.name, e.role]), [
      ['passport', 'Passport contract', 'owner'],
      ['application', 'GoonCitizen', 'participant'],
      ['application', 'Sensemaker', 'participant'],
      ['federation', 'Crew vault', 'member']
    ]);
    assert.deepStrictEqual(entries[1].messages.map((m) => m.id), ['m2', 'm1'], 'newest message first');
    const fed = entries[3];
    assert.deepStrictEqual(fed.messages.map((m) => m.id), ['m4'], 'a federation message joins its federation');
    assert.deepStrictEqual(
      { threshold: fed.federation!.threshold, signers: fed.federation!.signers, pending: fed.federation!.pendingWithdrawals },
      { threshold: 2, signers: 3, pending: 1 }
    );
  });

  it('shows a federation invitation, and keeps the Passport contract when nothing else is known', function () {
    const invited = buildContractIndex({ passport: null, messages: [], federations: [federationState('invited')] });
    assert.strictEqual(invited[0].role, 'invited');
    const alone = buildContractIndex({ passport: { id: PASSPORT, frames: 1, digest: '00', messages: [], created: [] }, messages: [], federations: [] });
    assert.deepStrictEqual(alone.map((e) => e.kind), ['passport']);
  });

  it('filters by every search word', function () {
    const entries = buildContractIndex({
      passport: { id: PASSPORT, frames: 1, digest: '00', messages: [], created: [] },
      messages: [{ record: message('m1', 'Ironclad Haulers', '2026-12-01T00:00:00Z'), refs: { contractId: GOON, federationId: null, name: null } }],
      federations: [federationState('accepted')],
      names: { [GOON]: 'GoonCitizen' }
    });
    assert.deepStrictEqual(filterContracts(entries, 'goon ironclad').map((e) => e.id), [GOON]);
    assert.deepStrictEqual(filterContracts(entries, 'federation').map((e) => e.id), [FED]);
    assert.strictEqual(filterContracts(entries, '').length, 3);
  });

  it('names an application contract from a Hub that tracks it, and nothing else', async function () {
    const seen: string[] = [];
    const hub = async (url: string) => {
      seen.push(url);
      return { ok: true, json: async () => ({ application: { tracked: { name: 'GoonCitizen' } } }) };
    };
    assert.strictEqual(await fetchContractName('https://hub.fabric.pub/', GOON, hub), 'GoonCitizen');
    assert.deepStrictEqual(seen, [`https://hub.fabric.pub/contracts/${GOON}`]);
    assert.strictEqual(await fetchContractName('https://hub.fabric.pub', '../settings', hub), null);
    assert.strictEqual(await fetchContractName('https://hub.fabric.pub', GOON, async () => ({ ok: false, json: async () => ({}) })), null);
    assert.strictEqual(await fetchContractName('https://hub.fabric.pub', GOON, async () => { throw new Error('offline'); }), null);
  });
});
