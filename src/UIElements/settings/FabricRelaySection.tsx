'use strict';

import React, { useEffect, useState } from 'react';
import { Button, Checkbox, Form, Input, Label, List, Loader, Message, Modal } from 'semantic-ui-react';
import { FABRIC_MESH_STATUS_KEY } from '../../constants/fabricExtension';
import { FabricBackgroundMeshActions } from '../FabricBackgroundMeshActions';
import { testFabricSignalingReachable, type FabricSignalingTestOk } from '../../fabric/fabricWebRTCPeering';
import type { MeshStatus } from '../../background/fabricMeshOffscreen';
import type { FabricNode } from './nodeCatalog';
import {
  LOCALHOST_RELAY_DEFAULT_PORT,
  readRelay,
  relayAddress,
  relayNodes,
  relayPort,
  type FabricRelay,
  type FabricRelayChoice
} from './fabricRelay';
import { truncateMiddle } from './truncateMiddle';

const leadStyle: React.CSSProperties = {
  margin: '0 0 0.75em',
  color: 'rgba(0, 0, 0, 0.72)',
  fontSize: '0.9em'
};

const quietStyle: React.CSSProperties = {
  margin: '0.35em 0 0',
  color: 'rgba(0, 0, 0, 0.6)',
  fontSize: '0.85em'
};

type Props = {
  nodes: FabricNode[];
  onNodes: (nodes: FabricNode[]) => void;
  developerMode: boolean;
  shareAlias: boolean;
  onShareAlias: (share: boolean) => void;
  /** The default identity's nickname, if it has one. */
  alias: string | null;
  /** Settings page only: Messages and contracts. */
  contracts?: React.ReactNode;
};

/** The mesh peer's status, as the background last stored it. */
function useMeshStatus (): MeshStatus | null {
  const [status, setStatus] = useState<MeshStatus | null>(null);
  useEffect(() => {
    const session = typeof chrome !== 'undefined' && chrome.storage ? chrome.storage.session : undefined;
    if (!session) return undefined;
    let live = true;
    session.get(FABRIC_MESH_STATUS_KEY).then((got) => {
      if (live) setStatus((got[FABRIC_MESH_STATUS_KEY] as MeshStatus) ?? null);
    }).catch(() => undefined);
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>) => {
      const change = changes[FABRIC_MESH_STATUS_KEY];
      if (change) setStatus((change.newValue as MeshStatus) ?? null);
    };
    session.onChanged.addListener(onChanged);
    return () => {
      live = false;
      session.onChanged.removeListener(onChanged);
    };
  }, []);
  return status;
}

function PeerStatus (props: { status: MeshStatus | null; relay: string }): React.ReactElement {
  const { status, relay } = props;
  const onRelay = !!status && !!status.hubAddress && status.hubAddress.replace(/\/+$/, '') === relay;
  const named = status ? status.peers.filter((peer) => peer.alias) : [];
  return (
    <List divided relaxed size="small" aria-label="Passport peer">
      <List.Item>
        <List.Content>
          <List.Header>Passport peer</List.Header>
          <List.Description>
            {!onRelay && 'Not connected to this relay yet.'}
            {onRelay && status && `WebRTC · ${status.peers.length} ${status.peers.length === 1 ? 'peer' : 'peers'} verified`}
            {onRelay && status && status.pending ? ` · ${status.pending} in handshake` : ''}
          </List.Description>
        </List.Content>
      </List.Item>
      <List.Item>
        <List.Content>
          <List.Header>Mesh key</List.Header>
          <List.Description style={{ fontFamily: status && status.meshKey ? 'monospace' : undefined }}>
            {status && status.meshKey
              ? <span title={status.meshKey}>{truncateMiddle(status.meshKey, 10, 8)}</span>
              : 'Unlock Passport: the mesh signs each connection with a key from your master.'}
          </List.Description>
          <List.Description style={{ marginTop: '0.25em', color: 'rgba(0, 0, 0, 0.6)', fontSize: '0.85em' }}>
            Peers are known by the key that signs their session handshake, never by the relay&rsquo;s id for them.
          </List.Description>
        </List.Content>
      </List.Item>
      <List.Item>
        <List.Content>
          <List.Header>Local contract</List.Header>
          <List.Description style={{ fontFamily: status && status.contract ? 'monospace' : undefined }}>
            {status && status.contract
              ? `${truncateMiddle(status.contract.id, 10, 6)} · clock ${status.contract.clock}`
              : 'Unlock Passport to run the peer with your contract.'}
          </List.Description>
        </List.Content>
      </List.Item>
      {named.length > 0 && (
        <List.Item>
          <List.Content>
            <List.Header>Peers by nickname</List.Header>
            <List.Description>
              {named.map((peer) => (
                <Label key={peer.pubkey} size="small" title={`Peer ${peer.pubkey}`} style={{ margin: '0.25em 0.25em 0 0' }}>
                  {peer.alias!.name}
                </Label>
              ))}
            </List.Description>
          </List.Content>
        </List.Item>
      )}
    </List>
  );
}

export default function FabricRelaySection (props: Props): React.ReactElement {
  const { nodes, onNodes, developerMode, shareAlias, onShareAlias, alias } = props;
  const relay = readRelay(nodes);
  const [portDraft, setPortDraft] = useState(String(relay.choice === 'localhost' ? relay.port : LOCALHOST_RELAY_DEFAULT_PORT));
  const [testing, setTesting] = useState(false);
  const [ok, setOk] = useState<FabricSignalingTestOk | null>(null);
  const [error, setError] = useState<string | null>(null);
  const status = useMeshStatus();
  const address = relayAddress(relay);
  const portValid = relayPort(portDraft) != null;

  const choose = (choice: FabricRelayChoice) => {
    const port = relayPort(portDraft) ?? LOCALHOST_RELAY_DEFAULT_PORT;
    const next: FabricRelay = { choice, port };
    if (choice !== relay.choice || (choice === 'localhost' && port !== relay.port)) onNodes(relayNodes(next));
  };

  const applyPort = () => {
    const port = relayPort(portDraft);
    if (port != null && relay.choice === 'localhost' && port !== relay.port) onNodes(relayNodes({ choice: 'localhost', port }));
  };

  const test = async () => {
    setTesting(true);
    setOk(null);
    setError(null);
    try {
      setOk(await testFabricSignalingReachable(address, '/'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unknown error occurred');
    }
  };

  return (
    <>
      <h4 style={{ margin: '0 0 0.75em' }}>Fabric Relay</h4>
      <p style={leadStyle}>
        Passport runs its own Fabric peer. The relay introduces it to other peers over WebRTC, and also serves
        sign-in and the wallet.
      </p>
      <Form>
        <Form.Field>
          <Checkbox
            radio
            name="fabric-relay"
            label="hub.fabric.pub"
            checked={relay.choice === 'hub'}
            onChange={() => choose('hub')}
          />
        </Form.Field>
        {developerMode && (
          <Form.Field>
            <Checkbox
              radio
              name="fabric-relay"
              label="localhost"
              checked={relay.choice === 'localhost'}
              onChange={() => choose('localhost')}
            />
            <Input
              size="mini"
              label="Port"
              input={{ 'aria-label': 'Localhost relay port', inputMode: 'numeric' }}
              value={portDraft}
              error={!portValid}
              onChange={(e) => setPortDraft(e.target.value)}
              onBlur={applyPort}
              onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') applyPort(); }}
              style={{ marginLeft: '1.75em', marginTop: '0.4em', width: '9em' }}
            />
          </Form.Field>
        )}
      </Form>
      {!developerMode && (
        <p style={quietStyle}>Turn on Developer Mode (Settings → Developer) to use a relay on localhost.</p>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75em', margin: '0.75em 0 1em' }}>
        <code style={{ fontSize: '0.8em', wordBreak: 'break-all' }}>{address}</code>
        <Button type="button" size="mini" basic icon="plug" content="Test" onClick={() => { void test(); }} />
      </div>

      <PeerStatus status={status} relay={address} />

      <Form style={{ marginTop: '0.75em' }}>
        <Form.Field>
          <Checkbox
            toggle
            label="Share my nickname with connected peers"
            checked={shareAlias}
            onChange={(_, data) => onShareAlias(!!data.checked)}
          />
          <p style={quietStyle}>
            {alias
              ? <>Peers receive <strong>{alias}</strong>, signed by your default identity. Nothing else from your contract is shared.</>
              : 'Your default identity has no nickname yet. Rename Account 0 to give it one.'}
          </p>
        </Form.Field>
      </Form>

      {developerMode && (
        <div style={{ marginTop: '1em' }}>
          <FabricBackgroundMeshActions fabricNodes={nodes} />
        </div>
      )}

      {props.contracts ? (
        <div style={{ marginTop: '1.5em' }}>
          <h4 style={{ margin: '0 0 0.35em' }}>Contracts</h4>
          {props.contracts}
        </div>
      ) : null}

      <Modal open={testing} onClose={() => setTesting(false)} size="small">
        <Modal.Header>Test Fabric Relay</Modal.Header>
        <Modal.Content>
          {error ? (
            <Message negative>
              <Message.Header>Connection failed</Message.Header>
              <p>{error}</p>
            </Message>
          ) : !ok ? (
            <div style={{ textAlign: 'center', padding: '2em' }}>
              <Loader active inline="centered" />
              <p style={{ marginTop: '1em' }}>Opening WebSocket…</p>
            </div>
          ) : (
            <Message positive>
              <Message.Header>Relay reachable</Message.Header>
              <p style={{ wordBreak: 'break-all', fontFamily: 'monospace', fontSize: '0.85em' }}>{ok.url}</p>
              <p style={{ marginTop: '0.5em' }}>Subprotocol: <code>{ok.subprotocol}</code></p>
            </Message>
          )}
        </Modal.Content>
        <Modal.Actions>
          <Button onClick={() => setTesting(false)}>Close</Button>
        </Modal.Actions>
      </Modal>
    </>
  );
}
