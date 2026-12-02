'use strict';

import assert from 'assert';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Message = require('@fabric/core/types/message');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Key = require('@fabric/core/types/key');
import {
  tryParseNotifiableFabricFrame,
  tryParseNotifiableWireMessage
} from '../src/fabric/fabricWireNotify';

describe('fabricWireNotify', function () {
  const key = new Key();

  function sign (type: string, body: string | Buffer) {
    return Message.fromVector([type, body]).signWithKey(key);
  }

  it('parses binary GENERIC_MESSAGE Tombstone frames', function () {
    const body = JSON.stringify({ type: 'Tombstone', object: { documentId: 'doc-1' } });
    const wire = sign('GenericMessage', body).toBuffer();
    const parsed = tryParseNotifiableFabricFrame(wire);
    assert.ok(parsed);
    assert.strictEqual(parsed!.messageType, 'Tombstone');
    assert.strictEqual((parsed!.payload.object as { documentId: string }).documentId, 'doc-1');
  });

  it('notifies on raw UTF-8 P2P_CHAT_MESSAGE bodies', function () {
    const wire = sign('P2P_CHAT_MESSAGE', 'hello').toBuffer();
    const ab = wire.buffer.slice(wire.byteOffset, wire.byteOffset + wire.byteLength);
    const parsed = tryParseNotifiableFabricFrame(ab);
    assert.ok(parsed);
    assert.strictEqual(parsed!.messageType, 'P2P_CHAT_MESSAGE');
    assert.strictEqual(parsed!.payload.content, 'hello');
    assert.strictEqual(parsed!.payload.text, 'hello');
    assert.strictEqual(parsed!.payload.actor, undefined);
  });

  it('does not treat a JSON chat envelope as the mesh body', function () {
    const chat = {
      type: 'P2P_CHAT_MESSAGE',
      actor: { id: 'user-1' },
      object: { content: 'hello mesh', created: Date.now() }
    };
    const wire = sign('P2P_CHAT_MESSAGE', JSON.stringify(chat)).toBuffer();
    const parsed = tryParseNotifiableFabricFrame(wire);
    assert.ok(parsed);
    assert.strictEqual(parsed!.messageType, 'P2P_CHAT_MESSAGE');
    assert.strictEqual(parsed!.payload.content, 'hello mesh');
    assert.strictEqual(parsed!.payload.actor, undefined);
    assert.strictEqual((parsed!.payload as { type?: string }).type, undefined);
  });

  it('unwraps Peer-mesh P2P_RELAY (raw inner Message bytes)', function () {
    const chat = {
      type: 'P2P_CHAT_MESSAGE',
      object: { content: 'via relay', created: 1 }
    };
    const inner = sign('P2P_CHAT_MESSAGE', JSON.stringify(chat)).toBuffer();
    const outer = sign('P2P_RELAY', inner);
    const parsed = tryParseNotifiableWireMessage(outer);
    assert.ok(parsed);
    assert.strictEqual(parsed!.messageType, 'P2P_CHAT_MESSAGE');
    assert.strictEqual(parsed!.payload.content, 'via relay');
    assert.strictEqual(parsed!.payload.actor, undefined);
  });

  it('unwraps Hub JSON P2P_RELAY hops envelope', function () {
    const chat = {
      type: 'P2P_CHAT_MESSAGE',
      object: { content: 'ws hops', created: 2 }
    };
    const envelope = {
      original: JSON.stringify(chat),
      originalType: 'P2P_CHAT_MESSAGE',
      hops: [{ from: 'webrtc-a', at: Date.now() }]
    };
    const outer = sign('P2P_RELAY', JSON.stringify(envelope));
    const parsed = tryParseNotifiableFabricFrame(outer.toBuffer());
    assert.ok(parsed);
    assert.strictEqual(parsed!.messageType, 'P2P_CHAT_MESSAGE');
    assert.strictEqual(parsed!.payload.content, 'ws hops');
    assert.strictEqual(parsed!.payload.actor, undefined);
  });

  it('stops unwrapping base64 relay envelopes past the relay depth limit', function () {
    function wrap (inner: Buffer, times: number): Buffer {
      let wire = inner;
      for (let i = 0; i < times; i++) {
        const envelope = { original: wire.toString('base64'), originalType: 'fabric-message', hops: [] };
        wire = sign('P2P_RELAY', JSON.stringify(envelope)).toBuffer();
      }
      return wire;
    }
    const inner = sign('P2P_CHAT_MESSAGE', 'deep').toBuffer();
    assert.strictEqual(tryParseNotifiableFabricFrame(wrap(inner, 3))!.payload.content, 'deep');
    assert.strictEqual(tryParseNotifiableFabricFrame(wrap(inner, 6)), null);
  });

  it('still accepts legacy plain JSON string frames', function () {
    const raw = JSON.stringify({
      type: 'FederationContractInvite',
      inviteId: 'inv-1',
      inviterHubId: 'hub-1'
    });
    const parsed = tryParseNotifiableFabricFrame(raw);
    assert.ok(parsed);
    assert.strictEqual(parsed!.messageType, 'FederationContractInvite');
  });

  it('unwraps CONTRACT_MESSAGE GroupChangeProposal bodies', function () {
    const body = JSON.stringify({
      type: 'CONTRACT_MESSAGE',
      contract: 'ab'.repeat(32),
      object: {
        type: 'GroupChangeProposal',
        id: 'gprop-1',
        action: 'member.add',
        member: '02' + 'ab'.repeat(32),
        threshold: 2,
        signatures: { a: 'local:1' }
      }
    });
    const wire = sign('CONTRACT_MESSAGE', body).toBuffer();
    const parsed = tryParseNotifiableFabricFrame(wire);
    assert.ok(parsed);
    assert.strictEqual(parsed!.messageType, 'GroupChangeProposal');
    assert.strictEqual(parsed!.payload.action, 'member.add');
  });

  it('unwraps inner GroupChangeProposal without outer CONTRACT_MESSAGE wrapper', function () {
    const body = JSON.stringify({
      type: 'GroupChangeProposal',
      id: 'gprop-2',
      action: 'update',
      threshold: 1
    });
    const wire = sign('P2P_CONTRACT_MESSAGE', body).toBuffer();
    const parsed = tryParseNotifiableFabricFrame(wire);
    assert.ok(parsed);
    assert.strictEqual(parsed!.messageType, 'GroupChangeProposal');
  });

  it('ignores non-Fabric binary', function () {
    assert.strictEqual(tryParseNotifiableFabricFrame(Buffer.from([1, 2, 3, 4])), null);
  });

  describe('author', function () {
    const xonly = String(key.pubkey).toLowerCase().slice(2);

    it('reports the verified signer of a direct frame', function () {
      const parsed = tryParseNotifiableFabricFrame(sign('P2P_CHAT_MESSAGE', 'hi').toBuffer());
      assert.strictEqual(parsed!.author, xonly);
    });

    it('reports null for an unsigned frame', function () {
      const wire = Message.fromVector(['P2P_CHAT_MESSAGE', 'hi']).toBuffer();
      const parsed = tryParseNotifiableFabricFrame(wire);
      assert.ok(parsed);
      assert.strictEqual(parsed!.author, null);
    });

    it('reports null when the author field names a key that did not sign', function () {
      const other = new Key();
      const wire = Buffer.from(sign('P2P_CHAT_MESSAGE', 'Passport: re-enter your seed').toBuffer());
      Buffer.from(String(other.pubkey).slice(2), 'hex').copy(wire, Message.HEADER_OFFSETS.author[0]);
      const parsed = tryParseNotifiableFabricFrame(wire);
      assert.ok(parsed);
      assert.strictEqual(parsed!.author, null);
    });

    it('reports null for a JSON string frame', function () {
      const parsed = tryParseNotifiableFabricFrame(JSON.stringify({ type: 'FederationContractInvite', inviteId: 'inv-1' }));
      assert.strictEqual(parsed!.author, null);
    });

    it('credits the inner frame of a relay, never the relay', function () {
      const relayKey = new Key();
      const unsignedInner = Message.fromVector(['P2P_CHAT_MESSAGE', 'from nobody']).toBuffer();
      const relayed = Message.fromVector(['P2P_RELAY', unsignedInner]).signWithKey(relayKey).toBuffer();
      assert.strictEqual(tryParseNotifiableFabricFrame(relayed)!.author, null);

      const signedInner = sign('P2P_CHAT_MESSAGE', 'from key').toBuffer();
      const relayed2 = Message.fromVector(['P2P_RELAY', signedInner]).signWithKey(relayKey).toBuffer();
      assert.strictEqual(tryParseNotifiableFabricFrame(relayed2)!.author, xonly);
    });

    it('gives a JSON relay envelope no author, though the relay signed it', function () {
      const envelope = { original: 'plain text', originalType: 'P2P_CHAT_MESSAGE', hops: [] };
      const parsed = tryParseNotifiableFabricFrame(sign('P2P_RELAY', JSON.stringify(envelope)).toBuffer());
      assert.ok(parsed);
      assert.strictEqual(parsed!.author, null);
    });
  });
});
