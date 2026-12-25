'use strict';

/**
 * Settings → Bitcoin. Three kinds of node, kept apart:
 *
 * - **Fabric edge nodes:** Fabric nodes that run the Bitcoin service and
 *   implement Hub (`<origin>/services/bitcoin`). Passport's Bitcoin RPC (and
 *   the Hub's watch-only xpub scans) go to the active one.
 * - **Light clients (SPV):** public Esplora servers. Passport checks what they
 *   say itself: header work, Merkle inclusion, and tips across operators
 *   (`src/utils/spvClient.ts`).
 * - **Bitcoin Core (RPC):** a `bitcoind` reached directly, for development.
 */

import React, { useState } from 'react';
import { Button, Dropdown, Form, Input, Label, List, Loader, Message, Modal, Popup, Table } from 'semantic-ui-react';
import { BITCOIN_HOST_PRESETS, bitcoinNodeKind, type BitcoinNode, type BitcoinNodeKind } from './nodeCatalog';
import { passportNodeListId } from './nodeListId';
import { truncateMiddle } from './truncateMiddle';
import { maskAuth } from '../../utils/settingsSecrets';
import {
  DEFAULT_LIGHT_CLIENT_NODES,
  LIGHT_CLIENT_NETWORKS,
  checkAgreement,
  readLightClientNode,
  type AgreementReport,
  type LightClientNetwork,
  type LightClientNode
} from '../../utils/spvClient';

interface BitcoinNodeTestResult {
  chain: string;
  blocks: number;
  headers: number;
  bestblockhash: string;
  difficulty: number;
  chainwork: string;
  mediantime: number;
}

const helpStyle: React.CSSProperties = {
  marginTop: '0.5em',
  fontSize: '0.85em',
  color: 'rgba(0, 0, 0, 0.62)'
};

const sectionStyle: React.CSSProperties = { marginTop: '1.5em' };

type Props = {
  nodes: BitcoinNode[];
  onNodes: (nodes: BitcoinNode[]) => void;
  lightClientNodes: LightClientNode[];
  onLightClientNodes: (nodes: LightClientNode[]) => void;
  xpubQueryToken: string;
  onXpubQueryToken: (token: string) => void;
};

function bitcoinRpcPostUrl (connectionString: string): string {
  const base = new URL(connectionString);
  const path = (base.pathname || '').replace(/\/+$/, '');
  if (path && path !== '/') {
    return `${base.origin}${path}`;
  }
  return base.origin;
}

function bitcoinRpcHeaders (connectionString: string): Record<string, string> {
  const url = new URL(connectionString);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (url.username || url.password) {
    headers.Authorization = `Basic ${btoa(`${url.username}:${url.password}`)}`;
  }
  return headers;
}

const NETWORK_LABELS: Record<LightClientNetwork, string> = {
  mainnet: 'Mainnet',
  testnet: 'Testnet3',
  testnet4: 'Testnet4',
  signet: 'Signet'
};

/** Whether an edge node's origin answers as a Fabric node (`/services/peering`). */
async function probeFabricNode (connectionString: string): Promise<boolean> {
  try {
    const response = await fetch(`${new URL(connectionString).origin}/services/peering`, { headers: { Accept: 'application/json' }, redirect: 'error' });
    if (!response.ok) return false;
    const body = await response.json();
    return !!body && typeof body === 'object';
  } catch {
    return false;
  }
}

export default function BitcoinNodesSection (props: Props): React.ReactElement {
  const { nodes, onNodes, lightClientNodes, onLightClientNodes, xpubQueryToken, onXpubQueryToken } = props;
  const [draft, setDraft] = useState<Record<BitcoinNodeKind, string>>({ edge: '', rpc: '' });
  const [testing, setTesting] = useState<BitcoinNode | null>(null);
  const [result, setResult] = useState<BitcoinNodeTestResult | null>(null);
  const [isFabricNode, setIsFabricNode] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [spvDraft, setSpvDraft] = useState('');
  const [spvNetwork, setSpvNetwork] = useState<LightClientNetwork>('mainnet');
  const [spvError, setSpvError] = useState<string | null>(null);
  const [checking, setChecking] = useState<LightClientNetwork | null>(null);
  const [reports, setReports] = useState<Partial<Record<LightClientNetwork, AgreementReport>>>({});

  const edges = nodes.filter((n) => n.kind === 'edge');
  const rpcs = nodes.filter((n) => n.kind !== 'edge');

  const add = (kind: BitcoinNodeKind) => {
    const connectionString = draft[kind].trim();
    if (!connectionString) return;
    onNodes([...nodes, {
      id: passportNodeListId(connectionString),
      connectionString,
      isActive: false,
      kind
    }]);
    setDraft({ ...draft, [kind]: '' });
  };

  const test = async (node: BitcoinNode) => {
    setTesting(node);
    setResult(null);
    setIsFabricNode(null);
    setError(null);
    setOpen(true);
    try {
      const response = await fetch(bitcoinRpcPostUrl(node.connectionString), {
        method: 'POST',
        headers: bitcoinRpcHeaders(node.connectionString),
        redirect: 'error',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'test',
          method: 'getblockchaininfo',
          params: []
        })
      });
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      if (data.error) throw new Error(data.error.message || 'RPC Error');
      setResult(data.result);
      if (node.kind === 'edge') setIsFabricNode(await probeFabricNode(node.connectionString));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unknown error occurred');
    }
  };

  const addLightClient = () => {
    setSpvError(null);
    const url = spvDraft.trim().replace(/\/+$/, '');
    const node = readLightClientNode({ id: passportNodeListId(url), url, network: spvNetwork, isActive: true });
    if (!node) {
      setSpvError('Enter an HTTPS Esplora API address, like https://mempool.space/api.');
      return;
    }
    if (lightClientNodes.some((n) => n.url === node.url && n.network === node.network)) {
      setSpvError('That server is already listed for this network.');
      return;
    }
    onLightClientNodes([...lightClientNodes, node]);
    setSpvDraft('');
  };

  const check = async (network: LightClientNetwork) => {
    setChecking(network);
    try {
      const report = await checkAgreement(lightClientNodes, network);
      setReports((r) => ({ ...r, [network]: report }));
    } finally {
      setChecking(null);
    }
  };

  const renderNode = (node: BitcoinNode) => (
    <List.Item key={node.id}>
      <List.Content>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1em' }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <List.Header style={{ fontFamily: 'monospace', fontSize: '0.8em' }}>
              {node.id}
              {node.isActive ? <Label size="mini" color="green" style={{ marginLeft: '0.5em' }}>Active</Label> : null}
            </List.Header>
            <List.Description style={{ fontFamily: 'monospace', fontSize: '0.8em' }}>
              <Popup
                content={maskAuth(node.connectionString)}
                trigger={<span style={{ cursor: 'pointer' }}>{truncateMiddle(maskAuth(node.connectionString), 20, 10)}</span>}
                position="top left"
                style={{ maxWidth: '500px', wordBreak: 'break-all' }}
              />
            </List.Description>
          </div>
          <div style={{ flexShrink: 0 }}>
            <Button.Group size="mini">
              <Button
                icon="plug"
                color="blue"
                onClick={() => { void test(node); }}
                title="Test connection"
                aria-label={`Test ${node.id}`}
              />
              <Button
                icon={node.isActive ? 'pause' : 'play'}
                color={node.isActive ? 'orange' : 'green'}
                onClick={() => onNodes(nodes.map(row => ({
                  ...row,
                  isActive: row.id === node.id ? !row.isActive : row.isActive
                })))}
                title={node.isActive ? 'Deactivate (RPC signing uses the active node)' : 'Set active for RPC'}
              />
              <Button
                icon="trash"
                color="red"
                onClick={() => onNodes(nodes.filter(row => row.id !== node.id))}
                title="Remove node"
                aria-label={`Remove ${node.id}`}
              />
            </Button.Group>
          </div>
        </div>
      </List.Content>
    </List.Item>
  );

  const renderAdd = (kind: BitcoinNodeKind) => (
    <List.Item>
      <List.Content>
        <Form>
          <Form.Field>
            <label>{kind === 'edge' ? 'Fabric edge node' : 'Bitcoin Core RPC'}</label>
            <Input
              aria-label={kind === 'edge' ? 'Fabric edge node address' : 'Bitcoin Core RPC address'}
              placeholder={kind === 'edge' ? 'https://hub.example/services/bitcoin' : 'http://user:pass@host:port'}
              value={draft[kind]}
              onChange={(e) => setDraft({ ...draft, [kind]: e.target.value })}
            />
            <Button.Group size="mini" style={{ marginTop: '0.5em', flexWrap: 'wrap' }}>
              {BITCOIN_HOST_PRESETS.filter((p) => p.kind === kind).map(p => (
                <Button
                  key={p.id}
                  type="button"
                  content={p.label}
                  onClick={() => setDraft({ ...draft, [kind]: p.connectionString })}
                />
              ))}
            </Button.Group>
            {kind === 'rpc' && draft.rpc.trim() && bitcoinNodeKind(draft.rpc.trim()) === 'edge' ? (
              <p style={helpStyle}>This address is a Fabric node&rsquo;s Bitcoin service: add it as an edge node instead.</p>
            ) : null}
          </Form.Field>
          <Button
            primary
            content={kind === 'edge' ? 'Add edge node' : 'Add RPC node'}
            onClick={() => add(kind)}
            disabled={!draft[kind].trim()}
          />
        </Form>
      </List.Content>
    </List.Item>
  );

  return (
    <>
      <h4 style={{ margin: '0 0 0.35em' }}>Fabric edge nodes</h4>
      <p style={{ ...helpStyle, marginTop: 0 }}>
        Fabric nodes that run the Bitcoin service and implement Hub. Passport&rsquo;s Bitcoin RPC and the wallet&rsquo;s
        watch-only scans go to the active one.
      </p>
      <List divided relaxed aria-label="Fabric edge nodes">
        {edges.map(renderNode)}
        {renderAdd('edge')}
      </List>
      <Form.Field style={{ marginTop: '1em', maxWidth: '32rem' }}>
        <label>Hub xpub query token (optional)</label>
        <Input
          type="password"
          autoComplete="off"
          placeholder="Matches FABRIC_BITCOIN_XPUB_QUERY_TOKEN when the hub requires it"
          value={xpubQueryToken}
          onChange={(e) => onXpubQueryToken(e.target.value)}
          fluid
        />
        <p style={helpStyle}>
          When the Hub gates watch-only <code style={{ fontSize: '0.85em' }}>GET /services/bitcoin/xpub</code> (balance and transaction scans), paste the same shared secret here. Leave empty for hubs that allow anonymous xpub queries.
        </p>
      </Form.Field>

      <div style={sectionStyle}>
        <h4 style={{ margin: '0 0 0.35em' }}>Light clients (SPV)</h4>
        <p style={{ ...helpStyle, marginTop: 0 }}>
          Public Esplora servers. Passport checks their answers itself: each block header&rsquo;s proof of work, that a
          transaction&rsquo;s Merkle proof matches its block, and that servers run by different people agree on the tip.
        </p>
        <List divided relaxed aria-label="Light clients">
          {LIGHT_CLIENT_NETWORKS.map((network) => {
            const rows = lightClientNodes.filter((n) => n.network === network);
            const report = reports[network];
            return (
              <List.Item key={network}>
                <List.Content>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5em' }}>
                    <strong>{NETWORK_LABELS[network]}</strong>
                    <Button
                      size="mini"
                      basic
                      icon="check circle outline"
                      content="Check"
                      aria-label={`Check ${NETWORK_LABELS[network]} light clients`}
                      loading={checking === network}
                      disabled={!rows.some((n) => n.isActive) || checking !== null}
                      onClick={() => { void check(network); }}
                    />
                  </div>
                  {rows.length ? (
                    <List size="small" style={{ margin: '0.35em 0 0' }}>
                      {rows.map((node) => {
                        const tip = report ? report.reports.find((r) => r.node.id === node.id) : null;
                        return (
                          <List.Item key={node.id}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5em' }}>
                              <span style={{ fontFamily: 'monospace', fontSize: '0.8em', flex: 1, minWidth: 0, wordBreak: 'break-all' }}>{node.url}</span>
                              {tip ? (
                                tip.ok
                                  ? <Label size="mini" color="green" title={tip.hash || ''}>Height {tip.height} · work checked</Label>
                                  : <Label size="mini" color="red" title={tip.error || ''}>Failed</Label>
                              ) : null}
                              <Button.Group size="mini">
                                <Button
                                  icon={node.isActive ? 'pause' : 'play'}
                                  color={node.isActive ? 'orange' : 'green'}
                                  title={node.isActive ? 'Stop using this server' : 'Use this server'}
                                  onClick={() => onLightClientNodes(lightClientNodes.map((n) => (n.id === node.id ? { ...n, isActive: !n.isActive } : n)))}
                                />
                                <Button
                                  icon="trash"
                                  color="red"
                                  title="Remove server"
                                  aria-label={`Remove ${node.url}`}
                                  onClick={() => onLightClientNodes(lightClientNodes.filter((n) => n.id !== node.id))}
                                />
                              </Button.Group>
                            </div>
                          </List.Item>
                        );
                      })}
                    </List>
                  ) : <p style={helpStyle}>No servers for this network.</p>}
                  {report ? (
                    <p style={{ ...helpStyle, color: report.agree && report.operators > 1 ? '#21ba45' : report.agree ? 'rgba(0,0,0,0.62)' : '#db2828' }}>
                      {!report.reports.some((r) => r.ok)
                        ? 'No server answered with a header that checks out.'
                        : report.agree
                          ? report.operators > 1
                            ? `${report.operators} operators agree on the tip.`
                            : 'One operator checked: add another to compare tips.'
                          : 'Servers disagree on the tip: one of them may be lagging or lying.'}
                    </p>
                  ) : null}
                </List.Content>
              </List.Item>
            );
          })}
          <List.Item>
            <List.Content>
              <Form>
                <Form.Group widths="equal">
                  <Form.Field>
                    <label>Esplora server</label>
                    <Input
                      aria-label="Esplora server address"
                      placeholder="https://mempool.space/api"
                      value={spvDraft}
                      onChange={(e) => setSpvDraft(e.target.value)}
                    />
                  </Form.Field>
                  <Form.Field>
                    <label>Network</label>
                    <Dropdown
                      selection
                      aria-label="Light client network"
                      value={spvNetwork}
                      options={LIGHT_CLIENT_NETWORKS.map((n) => ({ key: n, value: n, text: NETWORK_LABELS[n] }))}
                      onChange={(_e, d) => setSpvNetwork(d.value as LightClientNetwork)}
                    />
                  </Form.Field>
                </Form.Group>
                {spvError ? <Message negative size="tiny">{spvError}</Message> : null}
                <Button.Group size="mini" style={{ flexWrap: 'wrap' }}>
                  <Button primary content="Add light client" onClick={addLightClient} disabled={!spvDraft.trim()} />
                  <Button
                    type="button"
                    content="Restore public servers"
                    title="Add back any of the default public servers that were removed"
                    onClick={() => {
                      const missing = DEFAULT_LIGHT_CLIENT_NODES.filter((d) => !lightClientNodes.some((n) => n.id === d.id));
                      if (missing.length) onLightClientNodes([...lightClientNodes, ...missing.map((n) => ({ ...n }))]);
                    }}
                  />
                </Button.Group>
              </Form>
            </List.Content>
          </List.Item>
        </List>
      </div>

      <div style={sectionStyle}>
        <h4 style={{ margin: '0 0 0.35em' }}>Bitcoin Core (RPC)</h4>
        <p style={{ ...helpStyle, marginTop: 0 }}>A <code>bitcoind</code> reached directly over JSON-RPC, for development (regtest, your LAN).</p>
        <List divided relaxed aria-label="Bitcoin Core RPC nodes">
          {rpcs.map(renderNode)}
          {renderAdd('rpc')}
        </List>
      </div>

      <Modal open={open} onClose={() => setOpen(false)} size="small">
        <Modal.Header>
          Test Node Connection
          {testing && (
            <div style={{ fontSize: '0.8em', marginTop: '0.5em', fontFamily: 'monospace' }}>
              {testing.id}
            </div>
          )}
        </Modal.Header>
        <Modal.Content>
          {testing && (
            <div>
              {error ? (
                <Message negative>
                  <Message.Header>Connection Failed</Message.Header>
                  <p>{error}</p>
                </Message>
              ) : !result ? (
                <div style={{ textAlign: 'center', padding: '2em' }}>
                  <Loader active inline="centered" />
                  <p style={{ marginTop: '1em' }}>Testing connection...</p>
                </div>
              ) : (
                <div>
                  <Message positive>
                    <Message.Header>Connection Successful</Message.Header>
                    <p>Node is online and responding</p>
                  </Message>
                  {testing.kind === 'edge' && isFabricNode === false ? (
                    <Message warning size="small">
                      Bitcoin answers here, but this origin doesn&rsquo;t answer as a Fabric node (<code>/services/peering</code>).
                    </Message>
                  ) : null}
                  {testing.kind === 'edge' && isFabricNode ? (
                    <Message info size="small">This origin answers as a Fabric node.</Message>
                  ) : null}
                  <Table definition>
                    <Table.Body>
                      <Table.Row>
                        <Table.Cell>Chain</Table.Cell>
                        <Table.Cell>{result.chain}</Table.Cell>
                      </Table.Row>
                      <Table.Row>
                        <Table.Cell>Blocks</Table.Cell>
                        <Table.Cell>{result.blocks}</Table.Cell>
                      </Table.Row>
                      <Table.Row>
                        <Table.Cell>Headers</Table.Cell>
                        <Table.Cell>{result.headers}</Table.Cell>
                      </Table.Row>
                      <Table.Row>
                        <Table.Cell>Best Block</Table.Cell>
                        <Table.Cell style={{ fontFamily: 'monospace', fontSize: '0.8em', wordBreak: 'break-all' }}>
                          {result.bestblockhash}
                        </Table.Cell>
                      </Table.Row>
                      <Table.Row>
                        <Table.Cell>Difficulty</Table.Cell>
                        <Table.Cell>{result.difficulty}</Table.Cell>
                      </Table.Row>
                      <Table.Row>
                        <Table.Cell>Chain Work</Table.Cell>
                        <Table.Cell style={{ fontFamily: 'monospace' }}>{result.chainwork}</Table.Cell>
                      </Table.Row>
                      <Table.Row>
                        <Table.Cell>Median Time</Table.Cell>
                        <Table.Cell>{new Date(result.mediantime * 1000).toLocaleString()}</Table.Cell>
                      </Table.Row>
                    </Table.Body>
                  </Table>
                </div>
              )}
            </div>
          )}
        </Modal.Content>
        <Modal.Actions>
          <Button onClick={() => setOpen(false)}>Close</Button>
        </Modal.Actions>
      </Modal>
    </>
  );
}
