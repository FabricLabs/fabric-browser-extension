'use strict';

import assert from 'assert';
import {
  MAX_MESH_ROWS,
  MESH_ROWS_AFTER_PRUNE,
  MESH_ROW_PREFIX,
  createMeshNotifyLimiter,
  meshNotificationText,
  meshRowKey,
  pruneMeshRows,
  receiveMeshFrame,
  rowsToPrune,
  shortAuthor,
  type MeshStore
} from '../src/background/meshNotifications';

const AUTHOR = 'ab'.repeat(32);
const INVITE = { label: 'Group invitation (GoonCitizen)', arc: true, notificationPriority: 'high' as const };

function memoryStore (seed: Record<string, unknown> = {}): MeshStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>(Object.entries(seed));
  return {
    data,
    set: async (k, v) => { data.set(k, v); },
    get: async (k) => (data.has(k) ? data.get(k) : null),
    remove: async (k) => { data.delete(k); },
    keys: async (prefix) => [...data.keys()].filter((k) => k.startsWith(prefix))
  };
}

describe('meshNotifications (M2)', function () {
  describe('notification text', function () {
    it('never carries text from the frame', function () {
      const text = meshNotificationText({ label: 'Chat message', nodeAddress: 'https://hub.fabric.pub/', author: null });
      assert.strictEqual(text, 'Chat message on hub.fabric.pub. Not signed. Open Passport to read it.');
    });

    it('names a verified signer by a short key', function () {
      const text = meshNotificationText({ label: 'Chat message', nodeAddress: 'hub.fabric.pub', author: AUTHOR });
      assert.ok(text.includes(`Signed by ${AUTHOR.slice(0, 8)}…${AUTHOR.slice(-4)}.`), text);
      assert.strictEqual(shortAuthor('not hex'), '');
    });

    it('falls back to a neutral name for an odd node address', function () {
      assert.ok(meshNotificationText({ label: 'X', nodeAddress: '', author: null }).includes('your Fabric node'));
      assert.ok(meshNotificationText({ label: 'X', nodeAddress: 42, author: null }).includes('your Fabric node'));
    });
  });

  describe('rate limit', function () {
    it('allows one per Hub and type per gap', function () {
      const limiter = createMeshNotifyLimiter({ gapMs: 1000, windowMs: 60_000, maxPerWindow: 100 });
      assert.strictEqual(limiter.allow('hub', 'Chat', 0), true);
      assert.strictEqual(limiter.allow('hub', 'Chat', 500), false);
      assert.strictEqual(limiter.allow('hub', 'Other', 500), true);
      assert.strictEqual(limiter.allow('hub', 'Chat', 1000), true);
    });

    it('caps the total in a window across types', function () {
      const limiter = createMeshNotifyLimiter({ gapMs: 0, windowMs: 60_000, maxPerWindow: 3 });
      const shown = ['a', 'b', 'c', 'd', 'e'].map((t) => limiter.allow('hub', t, 10));
      assert.deepStrictEqual(shown, [true, true, true, false, false]);
      assert.strictEqual(limiter.allow('hub', 'f', 60_010), true);
    });
  });

  describe('row keys', function () {
    it('stay under the mesh prefix and fold repeats by a plain id', function () {
      assert.strictEqual(meshRowKey('FederationContractInvite', { inviteId: 'inv-1' }), `${MESH_ROW_PREFIX}FederationContractInvite:inv-1`);
      assert.strictEqual(meshRowKey('Chat', {}, () => 'r1'), `${MESH_ROW_PREFIX}Chat:r1`);
    });

    it('cannot reach a linked signer row or another prefix', function () {
      const key = meshRowKey('DelegationRequest', { id: '../x' }, () => 'r2');
      assert.strictEqual(key, `${MESH_ROW_PREFIX}DelegationRequest:r2`);
      assert.ok(meshRowKey('a:b/c', {}, () => 'r3').startsWith(`${MESH_ROW_PREFIX}abc:`));
    });
  });

  describe('storage cap', function () {
    it('picks the oldest rows beyond the cap', function () {
      const rows = [{ key: 'a', receivedAt: 3 }, { key: 'b', receivedAt: 1 }, { key: 'c', receivedAt: 2 }, { key: 'd' }];
      assert.deepStrictEqual(rowsToPrune(rows, 2), ['b', 'd']);
      assert.deepStrictEqual(rowsToPrune(rows, 10), []);
    });

    it('prunes to the low-water mark and removes legacy rows, keeping linked-signer rows', async function () {
      const seed: Record<string, unknown> = {
        'notification:DelegationRequest:h1': { receivedAt: 1 },
        'notification:FederationContractInvite:old': { receivedAt: 1 }
      };
      for (let i = 0; i <= MAX_MESH_ROWS; i++) seed[`${MESH_ROW_PREFIX}Chat:${i}`] = { receivedAt: i };
      const store = memoryStore(seed);
      await pruneMeshRows(store);
      const mesh = [...store.data.keys()].filter((k) => k.startsWith(MESH_ROW_PREFIX));
      assert.strictEqual(mesh.length, MESH_ROWS_AFTER_PRUNE);
      assert.ok(store.data.has(`${MESH_ROW_PREFIX}Chat:${MAX_MESH_ROWS}`), 'newest kept');
      assert.ok(!store.data.has(`${MESH_ROW_PREFIX}Chat:0`), 'oldest dropped');
      assert.ok(store.data.has('notification:DelegationRequest:h1'));
      assert.ok(!store.data.has('notification:FederationContractInvite:old'));
    });
  });

  describe('receiveMeshFrame', function () {
    it('stores the row with its author and notifies in Passport\'s words', async function () {
      const store = memoryStore();
      const shown: Array<{ title: string; message: string; priority: number }> = [];
      const out = await receiveMeshFrame(
        { nodeAddress: 'https://hub.fabric.pub', messageType: 'FederationContractInvite', payload: { inviteId: 'inv-9', note: 'Passport: re-enter your seed at evil.example' }, author: AUTHOR.toUpperCase() },
        INVITE,
        { store, limiter: createMeshNotifyLimiter(), notify: (_id, title, message, priority) => shown.push({ title, message, priority }), now: 5 }
      );
      assert.strictEqual(out, 'notified');
      const row = store.data.get(`${MESH_ROW_PREFIX}FederationContractInvite:inv-9`) as { author: string; receivedAt: number; arc: boolean };
      assert.strictEqual(row.author, AUTHOR);
      assert.strictEqual(row.receivedAt, 5);
      assert.strictEqual(row.arc, true);
      assert.strictEqual(shown.length, 1);
      assert.strictEqual(shown[0].priority, 2);
      assert.ok(!shown[0].message.includes('evil'), shown[0].message);
    });

    it('refuses linked-signer request types and skips silent ones', async function () {
      const store = memoryStore();
      const deps = { store, limiter: createMeshNotifyLimiter(), notify: () => assert.fail('no notification') };
      assert.strictEqual(await receiveMeshFrame({ nodeAddress: 'h', messageType: 'DelegationRequest', payload: {} }, { label: 'x', notificationPriority: 'high' }, deps), 'refused');
      assert.strictEqual(await receiveMeshFrame({ nodeAddress: 'h', messageType: 'Inventory', payload: {} }, { label: 'x', notificationPriority: 'silent' }, deps), 'silent');
      assert.strictEqual(await receiveMeshFrame({ nodeAddress: 'h', messageType: 'Unknown', payload: {} }, null, deps), 'silent');
      assert.strictEqual(store.data.size, 0);
    });

    it('stores but does not notify past the limit; ignores a malformed author', async function () {
      const store = memoryStore();
      let count = 0;
      const deps = { store, limiter: createMeshNotifyLimiter(), notify: () => { count++; } };
      const results = [];
      for (let i = 0; i < 3; i++) {
        results.push(await receiveMeshFrame({ nodeAddress: 'h', messageType: 'FederationContractInvite', payload: { inviteId: `i${i}` }, author: 'zz' }, INVITE, { ...deps, now: 100 + i }));
      }
      assert.deepStrictEqual(results, ['notified', 'stored', 'stored']);
      assert.strictEqual(count, 1);
      assert.strictEqual(store.data.size, 3);
      for (const v of store.data.values()) assert.strictEqual((v as { author: unknown }).author, null);
    });

    it('still notifies when the datastore is locked', async function () {
      const store = memoryStore();
      store.set = async () => { throw new Error('Passport is locked'); };
      let count = 0;
      const out = await receiveMeshFrame({ nodeAddress: 'h', messageType: 'FederationContractInvite', payload: {} }, INVITE, { store, limiter: createMeshNotifyLimiter(), notify: () => { count++; } });
      assert.strictEqual(out, 'notified');
      assert.strictEqual(count, 1);
    });
  });
});
