'use strict';

import assert from 'assert';
import {
  FABRIC_RELAY_HUB,
  LOCALHOST_RELAY_DEFAULT_PORT,
  normalizeRelayNodes,
  readRelay,
  relayLabel,
  relayNodes,
  relayPort
} from '../src/UIElements/settings/fabricRelay';
import { DEFAULT_FABRIC_NODES } from '../src/UIElements/settings/nodeCatalog';

describe('Fabric Relay settings', function () {
  it('defaults to hub.fabric.pub as the one active node', function () {
    assert.deepStrictEqual(DEFAULT_FABRIC_NODES, [{ id: 'fabric-relay-hub', hubAddress: FABRIC_RELAY_HUB, isActive: true }]);
    assert.deepStrictEqual(readRelay(DEFAULT_FABRIC_NODES), { choice: 'hub', port: LOCALHOST_RELAY_DEFAULT_PORT });
    assert.strictEqual(relayLabel(readRelay(DEFAULT_FABRIC_NODES)), 'hub.fabric.pub');
  });

  it('stores localhost with its port and reads it back', function () {
    const nodes = relayNodes({ choice: 'localhost', port: 3044 });
    assert.deepStrictEqual(nodes, [{ id: 'fabric-relay-localhost', hubAddress: 'http://localhost:3044', isActive: true }]);
    assert.deepStrictEqual(readRelay(nodes), { choice: 'localhost', port: 3044 });
    assert.strictEqual(relayLabel(readRelay(nodes)), 'localhost:3044');
  });

  it('reads 127.0.0.1 and [::1] nodes as localhost', function () {
    assert.deepStrictEqual(readRelay([{ id: 'a', hubAddress: 'http://127.0.0.1:8080', isActive: true }]), { choice: 'localhost', port: 8080 });
    assert.deepStrictEqual(readRelay([{ id: 'a', hubAddress: 'http://[::1]:3000', isActive: true }]), { choice: 'localhost', port: 3000 });
    assert.deepStrictEqual(readRelay([{ id: 'a', hubAddress: 'http://localhost', isActive: true }]), { choice: 'localhost', port: 80 });
  });

  it('reads old custom nodes, inactive lists, and junk as the default relay', function () {
    const old = [
      { id: 'hub-fabric-pub', hubAddress: 'https://hub.fabric.pub', isActive: false },
      { id: 'relay-goon-vc', hubAddress: 'https://relay.goon.vc', isActive: true }
    ];
    assert.strictEqual(readRelay(old).choice, 'hub');
    assert.strictEqual(readRelay([{ id: 'x', hubAddress: 'http://127.0.0.1:8080', isActive: false }]).choice, 'hub');
    assert.strictEqual(readRelay(undefined).choice, 'hub');
    assert.strictEqual(readRelay([{ id: 'x', hubAddress: 'not a url', isActive: true }]).choice, 'hub');
    assert.deepStrictEqual(normalizeRelayNodes(old, true), DEFAULT_FABRIC_NODES);
  });

  it('allows localhost only in Developer Mode', function () {
    const local = relayNodes({ choice: 'localhost', port: 3044 });
    assert.deepStrictEqual(normalizeRelayNodes(local, true), local);
    assert.deepStrictEqual(normalizeRelayNodes(local, false), DEFAULT_FABRIC_NODES);
  });

  it('accepts only real ports', function () {
    assert.strictEqual(relayPort('8080'), 8080);
    assert.strictEqual(relayPort(' 1 '), 1);
    for (const bad of ['', '0', '65536', '80a', '-1', '1.5', null]) assert.strictEqual(relayPort(bad), null, String(bad));
  });
});
