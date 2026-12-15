'use strict';

/**
 * Peers & sites: every site, Hub, Fabric node, mesh peer, and linked signer
 * this Passport has linked an identity to, one row per public key
 * (`peerBook`). A peer is the key it signed with: a site's sign-in, a peer
 * session, or a WebRTC mesh session handshake. Each row lists the web sites
 * that key answered for, with the identity each one saw. Sites that never
 * signed anything are listed apart, by address, as unverified.
 *
 * Filter by identity (which of the user's loaded identities a row saw) and
 * search by name, address, or key. Each row says which of the user's keys
 * that peer saw, and lets the user open its sites, end its open sessions, and
 * forget it. Forgetting removes Passport's sign-in
 * records (the next sign-in counts as new) and adds `UNLINK_PEER` to the
 * Passport contract; the peer keeps whatever it already saw.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Button, Dropdown, Icon, Input, Label, List, Loader, Message, Modal } from 'semantic-ui-react';
import { FABRIC_RUNTIME_PEER_SESSIONS_END } from '../constants/siteLogin';
import {
  forgetRegistrations,
  peerKey,
  presentedWarning,
  registrationOriginsOf,
  siteOriginsOf,
  type PeerEntry,
  type PeerLink
} from '../utils/peerBook';
import { forgetPeers } from '../utils/peerTrust';
import { forgetSignIns } from '../utils/signedInSites';
import {
  ALL_IDENTITIES,
  UNATTRIBUTED,
  filterPeers,
  identityOptions,
  peerSites,
  type LinkedSite,
  type LinkedSitesIdentity
} from '../utils/linkedSites';
import { sendRuntime as send, usePeerBook } from './usePeerBook';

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
  signer: 'Linked signer',
  mesh: 'Mesh'
};

const IDENTITY_LABELS: Record<string, string> = {
  main: 'Main identity',
  pairwise: 'Site-only identity',
  linked: 'Linked signer'
};

const IDENTITY_TIPS: Record<string, string> = {
  main: 'This site saw the account’s main identity key: other sites shown that key can tell it is you.',
  pairwise: 'This site saw a key Passport made for it alone.',
  linked: 'A linked signer answered this sign-in.'
};

const VIA_LABELS: Record<string, string> = {
  site: 'Signed in',
  peer: 'Peer session',
  relay: 'Registered'
};

function openSite (origin: string): void {
  if (typeof chrome !== 'undefined' && chrome.tabs && typeof chrome.tabs.create === 'function') {
    void chrome.tabs.create({ url: origin });
    return;
  }
  window.open(origin, '_blank', 'noopener');
}

function linkLine (link: PeerLink): string {
  const what = link.kind === 'relay' ? 'Registered' : link.kind === 'peer' ? 'Signed in by peer session' : 'Signed in';
  const from = link.origin ? ` from ${link.origin}` : '';
  if (!link.as) return `${what}${from}`;
  const shown = link.as.identity === 'main' ? 'your main identity' : link.as.identity === 'pairwise' ? 'its own identity' : 'a linked signer';
  return `${what}${from} · saw ${shown}, account #${link.as.account} on ${link.as.network}`;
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
  /** Peer row to open (and scroll to) when the list loads. */
  openPeerId?: string | null;
  /** Loaded identities, for the identity filter. */
  identities?: Array<LinkedSitesIdentity & { isCurrent?: boolean }>;
};

export default function PeersPanel (props: PeersPanelProps): React.ReactElement {
  const { master, relay, reload, onForgotten, onCopy, openPeerId, identities } = props;
  const { book, data, loading, error, setError, load } = usePeerBook(master, relay, reload);
  const [open, setOpen] = useState<string | null>(openPeerId || null);
  const [identity, setIdentity] = useState<string>(ALL_IDENTITIES);
  const [query, setQuery] = useState('');

  const filter = useMemo(() => identityOptions(book, identities || []), [book, identities]);
  const options = useMemo(() => {
    const opts = [{ key: ALL_IDENTITIES, value: ALL_IDENTITIES, text: `All identities (${book.length})` }];
    for (const o of filter.options) {
      opts.push({
        key: o.id,
        value: o.id,
        text: `${o.label} · #${o.account} ${o.network}${o.loaded ? '' : ' (not loaded)'} (${o.count})`
      });
    }
    if (filter.unattributed) opts.push({ key: UNATTRIBUTED, value: UNATTRIBUTED, text: `Older sign-ins (${filter.unattributed})` });
    return opts;
  }, [filter, book.length]);
  const shown = useMemo(() => filterPeers(book, { identity, query }), [book, identity, query]);
  const keyed = shown.filter((e) => e.key);
  const keyless = shown.filter((e) => !e.key);
  const [confirm, setConfirm] = useState<PeerEntry | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!openPeerId) return;
    setOpen(openPeerId);
    setIdentity(ALL_IDENTITIES);
    setQuery('');
  }, [openPeerId]);

  // Bring the requested row into view once it is listed.
  useEffect(() => {
    if (!openPeerId || !book.some((e) => e.id === openPeerId)) return;
    if (typeof document === 'undefined') return;
    const el = document.querySelector(`[data-peer-id="${CSS.escape(openPeerId)}"]`);
    if (el && typeof (el as HTMLElement).scrollIntoView === 'function') (el as HTMLElement).scrollIntoView({ block: 'nearest' });
  }, [openPeerId, book]);

  /** End the row's live sessions; throws unless the background confirms it. */
  const endSessions = async (entry: PeerEntry) => {
    if (!entry.sessions.length) return;
    const res = await send<{ ok?: boolean; error?: string }>({ type: FABRIC_RUNTIME_PEER_SESSIONS_END, sessionIds: entry.sessions.map((s) => s.sessionId) });
    if (!res || res.ok !== true) {
      throw new Error(`Could not end the session${entry.sessions.length === 1 ? '' : 's'}${res && res.error ? `: ${res.error}` : ''}. Nothing was forgotten.`);
    }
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

  const renderSite = (site: LinkedSite) => (
    <List.Item key={site.origin} data-site-origin={site.origin}>
      <List.Content>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4em', flexWrap: 'wrap' }}>
          <Icon name="world" style={{ color: 'rgba(255,255,255,0.7)' }} />
          <span style={{ color: 'rgba(255,255,255,0.9)', wordBreak: 'break-all' }}>{site.host}</span>
          {site.sessions ? <Label size="mini" color="green">{site.sessions === 1 ? 'Session open' : `${site.sessions} sessions open`}</Label> : null}
          {site.identity ? (
            <Label size="mini" basic title={IDENTITY_TIPS[site.identity]} style={{ background: 'transparent', color: site.identity === 'main' ? '#fbbd08' : 'rgba(255,255,255,0.75)' }}>
              {IDENTITY_LABELS[site.identity]}
            </Label>
          ) : null}
          <Button size="mini" inverted compact icon="external" content="Open" aria-label={`Open ${site.host}`} onClick={() => openSite(site.origin)} style={{ marginLeft: 'auto' }} />
        </div>
        <div style={{ ...muted, marginLeft: '1.5em' }}>
          {site.via.map((v) => VIA_LABELS[v] || v).join(' · ')}
          {site.last ? ` · last ${when(site.last)}` : ''}
          {site.pubkey ? <> · saw <code title={site.pubkey}>{short(site.pubkey)}</code></> : null}
        </div>
      </List.Content>
    </List.Item>
  );

  const renderRow = (entry: PeerEntry) => {
    const title = peerTitle(entry);
    const expanded = open === entry.id;
    const sites = peerSites(entry);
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
            {entry.mesh ? <Label size="mini" color="teal" title="Connected now over WebRTC; it signed the session handshake with this key">Connected</Label> : null}
            {entry.sessions.length ? <Label size="mini" color="green">{entry.sessions.length === 1 ? 'Session open' : `${entry.sessions.length} sessions open`}</Label> : null}
            {entry.kinds.filter((k) => (k !== 'hub' || !entry.relay) && k !== 'mesh').map((k) => (
              <Label key={k} size="mini" basic style={{ background: 'transparent', color: 'rgba(255,255,255,0.75)' }}>{KIND_LABELS[k] || k}</Label>
            ))}
            {!entry.key ? <Label size="mini" color="yellow" title="This peer never signed anything with a key">No key</Label> : null}
            {warning ? <Icon name="warning sign" color="yellow" title={warning} /> : null}
          </div>
          <div style={{ ...muted, marginLeft: '1.5em' }}>
            {entry.key
              ? <code title={entry.key}>{short(entry.key, 10, 8)}</code>
              : entry.links.length ? 'Legacy web: known by address only' : 'No key yet: known by address only'}
            {sites.length ? ` · ${sites.length === 1 ? sites[0].host : `${sites.length} sites`}` : ''}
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
              {entry.mesh ? (
                <div style={muted}>
                  Connected over WebRTC since {when(entry.mesh.connectedAt)}. Both sides signed and checked the Fabric
                  session handshake, bound to this connection.
                </div>
              ) : null}
              {sites.length ? (
                <List divided inverted size="mini" aria-label={`Sites for ${title}`} style={{ margin: '0.35em 0' }}>
                  {sites.map((site) => renderSite(site))}
                </List>
              ) : null}
              {entry.origins.filter((o) => !sites.some((site) => site.origin === o)).length ? (
                <div style={muted}>Addresses: {entry.origins.filter((o) => !sites.some((site) => site.origin === o)).join(', ')}</div>
              ) : null}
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
                    onClick={() => {
                      setError(null);
                      endSessions(entry)
                        .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                        .finally(load);
                    }}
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
        Everything your identities are linked to, one row per public key, with the sites each key answered for.
      </p>
      {!master ? <p style={{ ...muted, marginTop: '0.5em' }}>Unlock Passport to see your peers and sites.</p> : null}
      {error ? <Message negative size="tiny">{error}</Message> : null}
      {master && loading && !data ? <Loader active inline="centered" size="small" /> : null}
      {master && data ? (
        <>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4em', margin: '0.6em 0' }}>
            <Dropdown
              selection
              fluid
              aria-label="Identity"
              options={options}
              value={identity}
              onChange={(_e, d) => setIdentity(String(d.value || ALL_IDENTITIES))}
            />
            <Input
              fluid
              size="small"
              icon="search"
              placeholder="Search by name, site, or key…"
              aria-label="Search peers and sites"
              value={query}
              onChange={(_e, d) => setQuery(String(d.value || ''))}
            />
          </div>
          {book.length && !shown.length ? (
            <p style={{ ...muted, marginTop: '0.5em' }}>{query ? 'Nothing matches your search.' : 'This identity is not linked to anything yet.'}</p>
          ) : null}
          {keyed.length ? (
            <List divided inverted relaxed size="small" aria-label="Peers" style={{ marginTop: '0.5em' }}>
              {keyed.map(renderRow)}
            </List>
          ) : null}
          {keyless.length ? (
            <div role="group" aria-label="Without a key" style={{ marginTop: '0.9em' }}>
              <div style={{ color: 'white', fontSize: '0.85em', fontWeight: 600 }}>
                <Icon name="unlock" />
                Without a key
                <span style={{ ...muted, fontWeight: 400, marginLeft: '0.4em' }}>Known by address only: they never signed anything</span>
              </div>
              <List divided inverted relaxed size="small" aria-label="Sites without a key" style={{ marginTop: '0.35em' }}>
                {keyless.map(renderRow)}
              </List>
            </div>
          ) : null}
        </>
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
