'use strict';

/**
 * Peers: every site, Hub, Fabric node, peer, and linked signer this Passport
 * has linked an identity to, one row per public key (`peerBook`). A site that
 * never presented a key is listed by its address and marked unverified.
 *
 * Each row says which of the user's keys that peer saw, and lets the user end
 * its open sessions and forget it. Forgetting removes Passport's sign-in
 * records (the next sign-in counts as new) and adds `UNLINK_PEER` to the
 * Passport contract; the peer keeps whatever it already saw.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Icon, Label, List, Loader, Message, Modal } from 'semantic-ui-react';
import {
  FABRIC_RUNTIME_PEER_SESSIONS_END,
  FABRIC_RUNTIME_PEER_SESSIONS_LIST
} from '../constants/siteLogin';
import { DEFAULT_FABRIC_HUB_ORIGINS, loadFabricHubAllowlistExtras } from '../utils/fabricHubAllowlist';
import {
  buildPeerBook,
  forgetRegistrations,
  peerKey,
  presentedWarning,
  readRegistrations,
  registrationOriginsOf,
  siteOriginsOf,
  type PeerEntry,
  type PeerLink,
  type PeerSessionSummary
} from '../utils/peerBook';
import { forgetPeers, readKnownPeers } from '../utils/peerTrust';
import { forgetSignIns, readSignedInSites } from '../utils/signedInSites';
import { useDelegationState } from './delegationApi';

const muted: React.CSSProperties = { color: 'rgba(255,255,255,0.55)', fontSize: '0.78em' };

function short (key: string | null | undefined, head = 8, tail = 6): string {
  const k = String(key || '');
  return k.length > head + tail + 1 ? `${k.slice(0, head)}…${k.slice(-tail)}` : k;
}

function when (ms: number | null): string {
  return ms ? new Date(ms).toLocaleString() : '—';
}

/** The name a row goes by: its nickname, its site, or its key. */
export function peerTitle (entry: PeerEntry): string {
  if (entry.name) return entry.name;
  const origin = entry.origins[0];
  if (origin) {
    if (origin.startsWith('*.')) return origin;
    try {
      return new URL(origin).host;
    } catch {
      return origin;
    }
  }
  return entry.key ? `peer ${short(entry.key)}` : entry.id;
}

const KIND_LABELS: Record<string, string> = {
  site: 'Signed in',
  peer: 'Peer session',
  relay: 'Registered',
  hub: 'Trusted Hub',
  signer: 'Linked signer'
};

function linkLine (link: PeerLink): string {
  const what = link.kind === 'relay' ? 'Registered' : link.kind === 'peer' ? 'Signed in by peer session' : 'Signed in';
  const from = link.origin ? ` from ${link.origin}` : '';
  if (!link.as) return `${what}${from}`;
  const shown = link.as.identity === 'main' ? 'your main identity' : link.as.identity === 'pairwise' ? 'its own identity' : 'a linked signer';
  return `${what}${from} · saw ${shown}, account #${link.as.account} on ${link.as.network}`;
}

async function send<T> (message: Record<string, unknown>): Promise<T | null> {
  try {
    return await chrome.runtime.sendMessage(message) as T;
  } catch {
    return null;
  }
}

export type PeersPanelProps = {
  master: string | null;
  /** Origin of the Fabric Relay. */
  relay: string | null;
  /** Bump to reload (after a sign-in or registration elsewhere). */
  reload?: number;
  /** After Passport forgets a row: record `UNLINK_PEER`. */
  onForgotten?: (entry: PeerEntry, title: string) => void;
  onCopy?: (text: string, label: string) => void;
};

export default function PeersPanel (props: PeersPanelProps): React.ReactElement {
  const { master, relay, reload, onForgotten, onCopy } = props;
  const { state: delegation, refresh: refreshDelegation } = useDelegationState();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<{
    sites: Awaited<ReturnType<typeof readSignedInSites>>;
    peers: Awaited<ReturnType<typeof readKnownPeers>>;
    registrations: Awaited<ReturnType<typeof readRegistrations>>;
    sessions: PeerSessionSummary[];
    hubs: string[];
  } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<PeerEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);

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
        ? send<{ ok: boolean; sessions?: PeerSessionSummary[] }>({ type: FABRIC_RUNTIME_PEER_SESSIONS_LIST })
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
      signers
    });
  }, [data, delegation, relay]);

  const endSessions = async (entry: PeerEntry) => {
    if (!entry.sessions.length) return;
    await send({ type: FABRIC_RUNTIME_PEER_SESSIONS_END, sessionIds: entry.sessions.map((s) => s.sessionId) });
  };

  const forget = async (entry: PeerEntry) => {
    if (!master || !data) return;
    setBusy(true);
    setError(null);
    try {
      await endSessions(entry);
      await forgetSignIns(master, siteOriginsOf(entry));
      await forgetRegistrations(master, registrationOriginsOf(entry));
      const stored = Object.keys(data.peers).filter((k) => entry.key && peerKey(k) === entry.key);
      await forgetPeers(master, stored);
      if (onForgotten) onForgotten(entry, peerTitle(entry));
      setConfirm(null);
      setOpen(null);
      load();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /** Whether Passport holds anything about the row it can forget. */
  const forgettable = (entry: PeerEntry) => entry.links.length > 0 || entry.sessions.length > 0;

  const renderRow = (entry: PeerEntry) => {
    const title = peerTitle(entry);
    const expanded = open === entry.id;
    const warning = presentedWarning(entry);
    return (
      <List.Item key={entry.id} data-peer-id={entry.id}>
        <List.Content>
          <div
            role="button"
            tabIndex={0}
            aria-expanded={expanded}
            aria-label={`Peer ${title}`}
            onClick={() => setOpen(expanded ? null : entry.id)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(expanded ? null : entry.id); } }}
            style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.4em', flexWrap: 'wrap' }}
          >
            <Icon name={expanded ? 'caret down' : 'caret right'} />
            <strong style={{ color: 'rgba(255,255,255,0.92)', fontSize: '0.9em', wordBreak: 'break-all' }}>{title}</strong>
            {entry.relay ? <Label size="mini" color="blue">Relay</Label> : null}
            {entry.sessions.length ? <Label size="mini" color="green">{entry.sessions.length === 1 ? 'Session open' : `${entry.sessions.length} sessions open`}</Label> : null}
            {entry.kinds.filter((k) => k !== 'hub' || !entry.relay).map((k) => (
              <Label key={k} size="mini" basic style={{ background: 'transparent', color: 'rgba(255,255,255,0.75)' }}>{KIND_LABELS[k] || k}</Label>
            ))}
            {!entry.key ? <Label size="mini" color="yellow" title="This peer never signed anything with a key">No key</Label> : null}
            {warning ? <Icon name="warning sign" color="yellow" title={warning} /> : null}
          </div>
          <div style={{ ...muted, marginLeft: '1.5em' }}>
            {entry.key
              ? <code title={entry.key}>{short(entry.key, 10, 8)}</code>
              : entry.links.length ? 'Legacy web: known by address only' : 'No key yet: known by address only'}
            {entry.last ? ` · last ${when(entry.last)}` : ''}
          </div>
          {expanded ? (
            <div style={{ marginLeft: '1.5em', marginTop: '0.5em' }} aria-label={`Details for ${title}`}>
              {entry.key ? (
                <div style={{ ...muted, marginBottom: '0.4em' }}>
                  Public key <code style={{ wordBreak: 'break-all' }}>{entry.key}</code>
                  {onCopy ? <Icon name="copy" link style={{ marginLeft: '0.35em' }} onClick={() => onCopy(entry.key as string, 'Peer key')} /> : null}
                </div>
              ) : (
                <Message size="tiny" warning style={{ margin: '0 0 0.5em' }}>
                  {entry.links.length
                    ? 'This site never signed its sign-in request, so Passport knows it only by its address. Anyone who controls that address later is the same peer to Passport.'
                    : 'Passport has not signed in here yet, so it knows this peer only by its address. Its key is recorded at the first sign-in it signs.'}
                </Message>
              )}
              {warning ? <Message size="tiny" warning style={{ margin: '0 0 0.5em' }}>{warning}</Message> : null}
              {entry.origins.length ? <div style={muted}>Addresses: {entry.origins.join(', ')}</div> : null}
              {entry.presented.length ? (
                <div style={muted}>
                  Your keys it saw: {entry.presented.map((k) => <code key={k} title={k} style={{ marginRight: '0.4em' }}>{short(k)}</code>)}
                </div>
              ) : null}
              {entry.links.length ? (
                <List size="mini" style={{ margin: '0.35em 0' }}>
                  {entry.links.map((link, i) => (
                    <List.Item key={`${link.kind}-${link.origin}-${i}`} style={muted}>
                      {linkLine(link)} · {when(link.last)}
                    </List.Item>
                  ))}
                </List>
              ) : null}
              {entry.sessions.map((s) => (
                <div key={s.sessionId} style={{ ...muted, marginTop: '0.25em' }}>
                  Open session from {s.origin} ({s.transport === 'ws' ? 'WebSocket' : 'HTTP'}), until {when(s.expiresAt)}.
                  {' '}That page can act as you with this peer until then, or until Passport locks.
                </div>
              ))}
              {entry.trustedHub ? (
                <div style={muted}>
                  {entry.builtInHub ? 'Built-in trusted Hub.' : 'Trusted Hub (Settings → Security).'} Trusted Hubs see your
                  main identity by default when you sign in.
                </div>
              ) : null}
              {entry.relay ? <div style={muted}>Your Fabric Relay (Settings → Fabric).</div> : null}
              {entry.signer ? (
                <div style={muted}>
                  Linked signer: {entry.signer.name}{entry.signer.scopes.length ? ` (${entry.signer.scopes.join(', ')})` : ''}. Manage it in Settings → Security.
                </div>
              ) : null}
              <div style={{ marginTop: '0.5em', display: 'flex', gap: '0.4em' }}>
                {entry.sessions.length ? (
                  <Button
                    size="mini"
                    inverted
                    color="orange"
                    disabled={busy}
                    onClick={() => { void endSessions(entry).then(load); }}
                    content={entry.sessions.length === 1 ? 'End session' : 'End sessions'}
                  />
                ) : null}
                {forgettable(entry) ? (
                  <Button size="mini" inverted color="red" disabled={busy} onClick={() => setConfirm(entry)} content="Forget" />
                ) : null}
              </div>
            </div>
          ) : null}
        </List.Content>
      </List.Item>
    );
  };

  return (
    <div>
      <p style={{ ...muted, margin: 0 }}>
        Everything your identities are linked to, one row per public key.
      </p>
      {!master ? <p style={{ ...muted, marginTop: '0.5em' }}>Unlock Passport to see your peers.</p> : null}
      {error ? <Message negative size="tiny">{error}</Message> : null}
      {master && loading && !data ? <Loader active inline="centered" size="small" /> : null}
      {master && data ? (
        <List divided inverted relaxed size="small" aria-label="Peers" style={{ marginTop: '0.5em' }}>
          {book.map(renderRow)}
        </List>
      ) : null}

      <Modal open={!!confirm} size="tiny" aria-label="Forget peer" onClose={() => (busy ? undefined : setConfirm(null))}>
        <Modal.Header>Forget {confirm ? peerTitle(confirm) : ''}?</Modal.Header>
        <Modal.Content>
          <p>Passport will:</p>
          <ul>
            {confirm && confirm.sessions.length ? <li>end its open sessions;</li> : null}
            <li>forget its sign-ins and registrations, so the next one counts as new;</li>
            <li>add &ldquo;Forgot&rdquo; to your Passport contract&rsquo;s audit trail, which keeps the earlier entries.</li>
          </ul>
          <p>The peer keeps whatever it already saw, including your keys.</p>
          {confirm && confirm.trustedHub ? <p>It stays a trusted Hub until you remove it in Settings → Security.</p> : null}
          {confirm && confirm.signer ? <p>The linked signer stays linked until you remove it in Settings → Security.</p> : null}
        </Modal.Content>
        <Modal.Actions>
          <Button disabled={busy} onClick={() => setConfirm(null)} content="Cancel" />
          <Button negative loading={busy} disabled={busy} onClick={() => confirm && void forget(confirm)} content="Forget" />
        </Modal.Actions>
      </Modal>
    </div>
  );
}
