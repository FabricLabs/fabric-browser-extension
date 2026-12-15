'use strict';

/**
 * Loads every record the peer book folds (sign-ins, known peers,
 * registrations, open peer sessions, trusted Hubs, linked signers) and builds
 * it, with the peers connected over the WebRTC mesh now.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { FABRIC_RUNTIME_PEER_SESSIONS_LIST } from '../constants/siteLogin';
import { FABRIC_MESH_STATUS_KEY } from '../constants/fabricExtension';
import { DEFAULT_FABRIC_HUB_ORIGINS, loadFabricHubAllowlistExtras } from '../utils/fabricHubAllowlist';
import {
  buildPeerBook,
  readRegistrations,
  type MeshPeerInput,
  type PeerEntry,
  type PeerSessionSummary
} from '../utils/peerBook';
import { readKnownPeers } from '../utils/peerTrust';
import { readSignedInSites } from '../utils/signedInSites';
import { useDelegationState } from './delegationApi';

/** Peers connected over the WebRTC mesh, from the mesh status the offscreen document publishes. */
export function meshPeersOf (status: unknown): MeshPeerInput[] {
  const peers = status && typeof status === 'object' && Array.isArray((status as { peers?: unknown }).peers)
    ? (status as { peers: Array<Record<string, any>> }).peers
    : [];
  return peers
    .filter((p) => p && typeof p.pubkey === 'string')
    .map((p) => ({
      pubkey: p.pubkey,
      connectedAt: Number(p.connectedAt) || 0,
      alias: p.alias && typeof p.alias.name === 'string' ? p.alias.name : null
    }));
}

/** Live mesh peers, kept current from session storage. */
function useMeshPeers (): MeshPeerInput[] {
  const [mesh, setMesh] = useState<MeshPeerInput[]>([]);
  useEffect(() => {
    const session = typeof chrome !== 'undefined' && chrome.storage ? chrome.storage.session : null;
    if (!session) return undefined;
    let live = true;
    session.get(FABRIC_MESH_STATUS_KEY).then((got) => {
      if (live) setMesh(meshPeersOf(got[FABRIC_MESH_STATUS_KEY]));
    }).catch(() => {});
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'session' && changes[FABRIC_MESH_STATUS_KEY]) setMesh(meshPeersOf(changes[FABRIC_MESH_STATUS_KEY].newValue));
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => {
      live = false;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, []);
  return mesh;
}

export type PeerBookData = {
  sites: Awaited<ReturnType<typeof readSignedInSites>>;
  peers: Awaited<ReturnType<typeof readKnownPeers>>;
  registrations: Awaited<ReturnType<typeof readRegistrations>>;
  sessions: PeerSessionSummary[];
  hubs: string[];
};

export async function sendRuntime<T> (message: Record<string, unknown>): Promise<T | null> {
  try {
    return await chrome.runtime.sendMessage(message) as T;
  } catch {
    return null;
  }
}

export function usePeerBook (master: string | null, relay: string | null, reload?: number): {
  book: PeerEntry[];
  data: PeerBookData | null;
  loading: boolean;
  error: string | null;
  setError: (error: string | null) => void;
  /** Read everything again. */
  load: () => void;
} {
  const { state: delegation, refresh: refreshDelegation } = useDelegationState();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<PeerBookData | null>(null);
  const [tick, setTick] = useState(0);
  const mesh = useMeshPeers();

  const load = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let cancelled = false;
    if (!master) {
      setData(null);
      return undefined;
    }
    setLoading(true);
    setError(null);
    Promise.all([
      readSignedInSites(master),
      readKnownPeers(master),
      readRegistrations(master),
      typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function'
        ? sendRuntime<{ ok: boolean; sessions?: PeerSessionSummary[] }>({ type: FABRIC_RUNTIME_PEER_SESSIONS_LIST })
        : Promise.resolve(null),
      loadFabricHubAllowlistExtras().catch(() => [] as string[])
    ]).then(([sites, peers, registrations, sessions, hubs]) => {
      if (cancelled) return;
      setData({
        sites,
        peers,
        registrations,
        sessions: sessions && Array.isArray(sessions.sessions) ? sessions.sessions : [],
        hubs
      });
    }).catch((e: unknown) => {
      if (!cancelled) setError(e instanceof Error ? e.message : String(e));
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [master, reload, tick]);

  // The page's Refresh bumps `reload`: also re-read linked signers.
  useEffect(() => {
    if (reload) refreshDelegation();
  }, [reload]); // eslint-disable-line react-hooks/exhaustive-deps

  const book = useMemo(() => {
    if (!data) return [];
    const signers = (delegation && Array.isArray(delegation.signers) ? delegation.signers : []).map((s) => ({
      pubkey: s.pubkey,
      name: s.name,
      scopes: [...new Set(s.received.filter((g) => !g.revoked).flatMap((g) => g.scopes))]
    }));
    return buildPeerBook({
      sites: data.sites,
      peers: data.peers,
      sessions: data.sessions,
      registrations: data.registrations,
      hubs: data.hubs,
      builtInHubs: DEFAULT_FABRIC_HUB_ORIGINS,
      relay,
      signers,
      mesh
    });
  }, [data, delegation, relay, mesh]);

  return { book, data, loading, error, setError, load };
}
