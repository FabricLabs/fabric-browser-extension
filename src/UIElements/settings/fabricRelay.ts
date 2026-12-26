'use strict';

/**
 * The Fabric Relay: the one Fabric node Passport's peer uses for WebRTC
 * signaling, Hub sign-in, and the wallet. It is stored as the single active
 * row of `settings.fabricNodes`, which the background, the allowlist, and the
 * wallet already read.
 *
 * - `hub.fabric.pub` is the default and the only choice for most people.
 * - `localhost` (any port) is offered only in Developer Mode, for a local Hub
 *   (`node scripts/hub.js`, port 8080) or another local Fabric node.
 */

import type { FabricNode } from './nodeCatalog';

export type FabricRelayChoice = 'hub' | 'localhost';

export interface FabricRelay {
  choice: FabricRelayChoice;
  /** Port of the localhost relay; kept while `choice` is `hub` so switching back keeps it. */
  port: number;
}

export const FABRIC_RELAY_HUB = 'https://hub.fabric.pub';
/** Local `@fabric/hub` (`node scripts/hub.js`). */
export const LOCALHOST_RELAY_DEFAULT_PORT = 8080;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export const FABRIC_RELAY_DEFAULT: FabricRelay = Object.freeze({ choice: 'hub', port: LOCALHOST_RELAY_DEFAULT_PORT });

/** A TCP port (1–65535), or null. */
export function relayPort (value: unknown): number | null {
  const text = String(value ?? '').trim();
  if (!/^\d{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

export function localhostRelayAddress (port: number): string {
  return `http://localhost:${relayPort(port) ?? LOCALHOST_RELAY_DEFAULT_PORT}`;
}

/** Base URL of a relay. */
export function relayAddress (relay: FabricRelay): string {
  return relay.choice === 'localhost' ? localhostRelayAddress(relay.port) : FABRIC_RELAY_HUB;
}

/** The relay as `settings.fabricNodes`: one active row. */
export function relayNodes (relay: FabricRelay): FabricNode[] {
  return [{
    id: relay.choice === 'localhost' ? 'fabric-relay-localhost' : 'fabric-relay-hub',
    hubAddress: relayAddress(relay),
    isActive: true
  }];
}

/**
 * Reads the relay back from stored nodes. A local active node is `localhost`
 * with its port; anything else (no active node, an old custom node) is the
 * default relay.
 */
export function readRelay (nodes: unknown): FabricRelay {
  const list = Array.isArray(nodes) ? nodes as Array<Partial<FabricNode>> : [];
  const active = list.find((node) => node && node.isActive && typeof node.hubAddress === 'string');
  if (!active) return { ...FABRIC_RELAY_DEFAULT };
  let url: URL;
  try {
    url = new URL(String(active.hubAddress));
  } catch {
    return { ...FABRIC_RELAY_DEFAULT };
  }
  if (!LOCAL_HOSTS.has(url.hostname)) return { ...FABRIC_RELAY_DEFAULT };
  const port = relayPort(url.port) ?? (url.protocol === 'https:' ? 443 : 80);
  return { choice: 'localhost', port };
}

/**
 * Stored nodes reduced to the relay. Without Developer Mode only the default
 * relay is allowed, so a saved localhost relay falls back to it.
 */
export function normalizeRelayNodes (nodes: unknown, developerMode: boolean): FabricNode[] {
  const relay = readRelay(nodes);
  if (!developerMode && relay.choice !== 'hub') return relayNodes({ ...relay, choice: 'hub' });
  return relayNodes(relay);
}

/** Short label of the relay for menus. */
export function relayLabel (relay: FabricRelay): string {
  return relay.choice === 'localhost' ? `localhost:${relay.port}` : 'hub.fabric.pub';
}
