'use strict';

import { FABRIC_RELAY_DEFAULT, relayNodes } from './fabricRelay';

/**
 * - `edge`: a Fabric edge node, a Fabric node that runs the Bitcoin service and
 *   implements Hub (`<origin>/services/bitcoin`, JSON-RPC passthrough).
 * - `rpc`: a Bitcoin Core node reached directly over JSON-RPC (development).
 * Light clients (SPV) are kept apart: `src/utils/spvClient.ts`.
 */
export type BitcoinNodeKind = 'edge' | 'rpc';

export interface BitcoinNode {
  id: string;
  connectionString: string;
  isActive: boolean;
  kind: BitcoinNodeKind;
}

/** What a connection string points at: a Hub's Bitcoin service is an edge node. */
export function bitcoinNodeKind (connectionString: string): BitcoinNodeKind {
  try {
    return /\/services\/bitcoin\/?$/.test(new URL(connectionString).pathname) ? 'edge' : 'rpc';
  } catch {
    return 'rpc';
  }
}

/** Stored Bitcoin nodes with their kind (older settings had none), or the defaults. */
export function normalizeBitcoinNodes (value: unknown): BitcoinNode[] {
  if (!Array.isArray(value)) return DEFAULT_BITCOIN_NODES.map((n) => ({ ...n }));
  return value
    .filter((n) => n && typeof n.id === 'string' && typeof n.connectionString === 'string')
    .map((n) => ({
      id: n.id,
      connectionString: n.connectionString,
      isActive: n.isActive === true,
      kind: n.kind === 'edge' || n.kind === 'rpc' ? n.kind : bitcoinNodeKind(n.connectionString)
    }));
}

/** A Fabric node (the Fabric Relay): Hub base URL for WebSocket signaling (WebRTC); same shape as Bridge `hubAddress`. */
export interface FabricNode {
  id: string;
  hubAddress: string;
  isActive: boolean;
}

/** Public Hub JSON-RPC passthrough (`verifymessage`, etc.); no wallet RPC without bitcoind behind the Hub. */
const HUB_FABRIC_BITCOIN_RPC = 'https://hub.fabric.pub/services/bitcoin';

/** Default Fabric playnet-style bitcoind RPC (regtest); only the host changes for LAN presets. */
function playnetBitcoindUrl (host: string): string {
  return `http://ahp7iuGhae8mooBahFaYieyaixei6too:naiRe9wo5vieFayohje5aegheenoh4ee@${host}:20444`;
}

export const DEFAULT_BITCOIN_NODES: BitcoinNode[] = [
  { id: 'hub-fabric-pub', connectionString: HUB_FABRIC_BITCOIN_RPC, isActive: true, kind: 'edge' },
  { id: 'playnet-regtest', connectionString: playnetBitcoindUrl('127.0.0.1'), isActive: false, kind: 'rpc' },
  { id: 'lan-192-168-50-5', connectionString: playnetBitcoindUrl('192.168.50.5'), isActive: false, kind: 'rpc' },
  { id: 'lan-192-168-50-2', connectionString: playnetBitcoindUrl('192.168.50.2'), isActive: false, kind: 'rpc' }
];

/** Quick-fill for the "Add node" fields (same URLs as defaults). */
export const BITCOIN_HOST_PRESETS: ReadonlyArray<{ id: string; label: string; connectionString: string; kind: BitcoinNodeKind }> = [
  { id: 'hub', label: 'hub.fabric.pub', connectionString: HUB_FABRIC_BITCOIN_RPC, kind: 'edge' },
  { id: 'playnet', label: '127.0.0.1 (playnet)', connectionString: playnetBitcoindUrl('127.0.0.1'), kind: 'rpc' },
  { id: 'lan50-5', label: '192.168.50.5', connectionString: playnetBitcoindUrl('192.168.50.5'), kind: 'rpc' },
  { id: 'lan50-2', label: '192.168.50.2', connectionString: playnetBitcoindUrl('192.168.50.2'), kind: 'rpc' }
];

/** The Fabric Relay as stored nodes: hub.fabric.pub, active (see `fabricRelay.ts`). */
export const DEFAULT_FABRIC_NODES: FabricNode[] = relayNodes(FABRIC_RELAY_DEFAULT);
