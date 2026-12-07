'use strict';

import { FABRIC_RELAY_DEFAULT, relayNodes } from './fabricRelay';

export interface BitcoinNode {
  id: string;
  connectionString: string;
  isActive: boolean;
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
  { id: 'hub-fabric-pub', connectionString: HUB_FABRIC_BITCOIN_RPC, isActive: true },
  { id: 'playnet-regtest', connectionString: playnetBitcoindUrl('127.0.0.1'), isActive: false },
  { id: 'lan-192-168-50-5', connectionString: playnetBitcoindUrl('192.168.50.5'), isActive: false },
  { id: 'lan-192-168-50-2', connectionString: playnetBitcoindUrl('192.168.50.2'), isActive: false }
];

/** Quick-fill for the "Add node" field (same URLs as defaults). */
export const BITCOIN_HOST_PRESETS: ReadonlyArray<{ id: string; label: string; connectionString: string }> = [
  { id: 'hub', label: 'hub.fabric.pub', connectionString: HUB_FABRIC_BITCOIN_RPC },
  { id: 'playnet', label: '127.0.0.1 (playnet)', connectionString: playnetBitcoindUrl('127.0.0.1') },
  { id: 'lan50-5', label: '192.168.50.5', connectionString: playnetBitcoindUrl('192.168.50.5') },
  { id: 'lan50-2', label: '192.168.50.2', connectionString: playnetBitcoindUrl('192.168.50.2') }
];

/** The Fabric Relay as stored nodes: hub.fabric.pub, active (see `fabricRelay.ts`). */
export const DEFAULT_FABRIC_NODES: FabricNode[] = relayNodes(FABRIC_RELAY_DEFAULT);
