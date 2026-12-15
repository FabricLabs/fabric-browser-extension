'use strict';

/**
 * Receive: the account's current receive address as a QR code (a BIP21
 * `bitcoin:` URI, with an optional amount and label), and every address
 * Passport has handed out for this account, newest first.
 *
 * The current address is never one that has already received coins: once the
 * node shows coins at it, the next index is handed out. New addresses stop at
 * the gap limit, so a wallet restoring the seed still finds every payment.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Form, Icon, Input, Label, List, Loader, Message, Segment } from 'semantic-ui-react';
import { deriveWalletAddress, fetchTransactionHistory, fetchWalletUtxos, type FabricBitcoinHttpOpts } from '../fabric/bitcoinService';
import { buildBitcoinUri, parseSatsInput, readWalletUtxos } from '../fabric/bitcoinPayment';
import { encodeQr, qrSvgPath } from '../fabric/qrCode';
import {
  GAP_LIMIT,
  currentReceive,
  lastReceiveIndex,
  loadAddressBook,
  nextReceive,
  receiveGap,
  updateAddressBook,
  walletIdFor,
  type WalletAddressBook
} from '../utils/walletAddressBook';
import { swallowNonFatal } from '../utils/nonFatal';
import type { VaultIdentity } from '../utils/passportVault';

export const darkPanel: React.CSSProperties = {
  background: '#2a2b2d',
  border: '1px solid rgba(255,255,255,0.12)',
  color: 'rgba(255,255,255,0.92)'
};
export const mutedText: React.CSSProperties = { color: 'rgba(255,255,255,0.6)', fontSize: '0.82em' };
const fieldLabel: React.CSSProperties = { color: 'rgba(255,255,255,0.7)', fontSize: '0.85em' };

export function truncate (s: string, head = 10, tail = 8): string {
  return s.length > head + tail + 1 ? `${s.slice(0, head)}…${s.slice(-tail)}` : s;
}

export function QrImage ({ text, size = 200, label }: { text: string; size?: number; label: string }) {
  const qr = useMemo(() => {
    try {
      return encodeQr(text);
    } catch (err: unknown) {
      swallowNonFatal('qr-encode', err);
      return null;
    }
  }, [text]);
  if (!qr) return null;
  const dim = qr.size + 8;
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${dim} ${dim}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      style={{ background: '#fff', borderRadius: 4, display: 'block', margin: '0 auto' }}
    >
      <path d={qrSvgPath(qr)} fill="#000" />
    </svg>
  );
}

export interface BitcoinReceivePageProps {
  account: VaultIdentity | null;
  unlocked: boolean;
  hubBase: string | null;
  /** Why the node cannot serve this account (network mismatch), if it cannot. */
  nodeProblem: string | null;
  httpOpts: FabricBitcoinHttpOpts;
  onIndexChange?: (index: number) => void;
  onCopy: (text: string, label: string) => void;
  onBack: () => void;
}

export default function BitcoinReceivePage (props: BitcoinReceivePageProps) {
  const { account, unlocked, hubBase, nodeProblem, httpOpts, onIndexChange, onCopy, onBack } = props;
  const pair = account ? `${account.network}:${account.account}` : '';
  const xpub = account && unlocked ? account.wallet.segwit.xpub : '';
  const wallet = account ? walletIdFor(account.wallet.segwit.xpub) : '';
  const [book, setBook] = useState<WalletAddressBook | null>(null);
  const [shownIndex, setShownIndex] = useState<number | null>(null);
  const [amountSats, setAmountSats] = useState('');
  const [label, setLabel] = useState('');
  const [used, setUsed] = useState<Set<string>>(new Set());
  /** One past the highest receive index the node shows holding coins (a restored seed may have some). */
  const [usedFrom, setUsedFrom] = useState(0);
  const [usedLoaded, setUsedLoaded] = useState(false);
  const [usedLoading, setUsedLoading] = useState(false);
  const [addressError, setAddressError] = useState<string | null>(null);
  /** The user picked an older address from the list: do not move them off it. */
  const pinned = useRef(false);

  const derive = useCallback(
    (chain: number, index: number) => (xpub && account ? deriveWalletAddress(xpub, account.network, chain, index) : null),
    [xpub, account && account.network]
  );

  // Which addresses have received coins (history + current coins).
  useEffect(() => {
    let cancelled = false;
    setUsed(new Set());
    setUsedFrom(0);
    setUsedLoaded(false);
    if (!hubBase || !xpub || !account || nodeProblem) return;
    setUsedLoading(true);
    const opts = { ...httpOpts, standardXpub: account.wallet.standard.xpub };
    Promise.allSettled([
      fetchTransactionHistory(hubBase, xpub, account.network, 100, opts),
      fetchWalletUtxos(hubBase, xpub, account.network, opts)
    ]).then(([txs, utxos]) => {
      if (cancelled) return;
      const seen = new Set<string>();
      let from = 0;
      if (txs.status === 'fulfilled') txs.value.forEach((t) => { if (t.address) seen.add(t.address); });
      if (utxos.status === 'fulfilled') {
        readWalletUtxos(utxos.value, account.network).forEach((u) => {
          if (u.address) seen.add(u.address);
          if (u.chain === 0 && u.index != null && u.account === 'segwit') from = Math.max(from, u.index + 1);
        });
      }
      setUsed(seen);
      setUsedFrom(from);
      setUsedLoaded(true);
    }).finally(() => { if (!cancelled) setUsedLoading(false); });
    return () => { cancelled = true; };
  }, [hubBase, xpub, nodeProblem]);

  // Show the newest address while it is unused; once it has received coins, hand out the next.
  useEffect(() => {
    let cancelled = false;
    setAddressError(null);
    if (!pair || !xpub || !account) {
      setBook(null);
      setShownIndex(null);
      return;
    }
    (async () => {
      await loadAddressBook(pair, wallet, derive);
      let choice: ReturnType<typeof currentReceive> | null = null;
      const next = await updateAddressBook(pair, wallet, (b) => {
        choice = currentReceive(b, (a) => used.has(a), derive, usedFrom);
        return choice.ok && choice.issued ? choice.book : null;
      });
      if (cancelled) return;
      setBook(next);
      const picked = choice as ReturnType<typeof currentReceive> | null;
      if (!picked) return;
      if (!picked.ok) {
        setAddressError(picked.error);
        setShownIndex((prev) => (prev != null ? prev : lastReceiveIndex(next)));
        return;
      }
      if (!pinned.current || picked.issued) {
        pinned.current = false;
        setShownIndex(picked.index);
      }
    })().catch((err: unknown) => swallowNonFatal('receive-address-book', err));
    return () => { cancelled = true; };
  }, [pair, wallet, xpub, usedLoaded]);

  useEffect(() => {
    if (shownIndex != null && onIndexChange) onIndexChange(shownIndex);
  }, [shownIndex]);

  const shownAddress = account && xpub && shownIndex != null ? deriveWalletAddress(xpub, account.network, 0, shownIndex) : null;
  // A non-blank amount must be a whole number of sats within the supply, or there is no request to show.
  const amount = parseSatsInput(amountSats);
  const uri = shownAddress && amount.ok
    ? buildBitcoinUri({ address: shownAddress, amountSats: amount.sats, label: label.trim() || null })
    : '';
  const gap = book ? receiveGap(book, (a) => used.has(a), derive) : 0;

  const handleNewAddress = async () => {
    if (!book || !account || !xpub) return;
    setAddressError(null);
    try {
      let choice: ReturnType<typeof nextReceive> | null = null;
      const next = await updateAddressBook(pair, wallet, (b) => {
        choice = nextReceive(b, (a) => used.has(a), derive, usedFrom);
        return choice.ok ? choice.book : null;
      });
      setBook(next);
      const picked = choice as ReturnType<typeof nextReceive> | null;
      if (!picked) return;
      if (!picked.ok) {
        setAddressError(picked.error);
        return;
      }
      pinned.current = false;
      setShownIndex(picked.index);
    } catch (err: unknown) {
      swallowNonFatal('receive-address-save', err);
      setAddressError('Could not save the new address.');
    }
  };

  return (
    <div className="fade-in" style={{ width: '100%' }}>
      <h3 style={{ margin: '0 0 0.75em', color: 'white', fontSize: '1.05em' }}>
        <Icon name="qrcode" style={{ marginRight: '0.35em' }} />
        Receive
      </h3>
      <Segment inverted style={darkPanel} aria-label="Receive address">
        {account ? (
          <p style={{ ...mutedText, margin: '0 0 0.75em' }}>
            {account.name} · account #{account.account} on {account.network}
          </p>
        ) : null}
        {!unlocked ? (
          <p style={mutedText}>Unlock Passport to show a receive address.</p>
        ) : !book ? (
          <Loader active inline="centered" size="small" />
        ) : shownAddress ? (
          <>
            {uri ? <QrImage text={uri} label={`QR code for ${uri}`} /> : null}
            <div style={{ margin: '0.75em 0 0.25em', ...mutedText }}>
              Address #{shownIndex} (SegWit, BIP84){used.has(shownAddress) ? ' · has received coins' : ''}
            </div>
            <div
              data-testid="receive-address"
              style={{ wordBreak: 'break-all', fontFamily: 'monospace', fontSize: '0.88em', padding: '0.6em', background: '#1f2022', borderRadius: 4 }}
            >
              {shownAddress}
            </div>
            {used.has(shownAddress) ? (
              <Message size="tiny" warning style={{ marginTop: '0.5em' }}>
                <p>This address has already received coins. Use a new one so payments are not linked together.</p>
              </Message>
            ) : null}
            <Form inverted style={{ marginTop: '0.75em' }}>
              <Form.Group widths="equal" style={{ marginBottom: '0.5em' }}>
                <Form.Field>
                  <label style={fieldLabel}>Amount (sats, optional)</label>
                  <Input
                    type="number"
                    min={1}
                    size="small"
                    value={amountSats}
                    placeholder="any"
                    error={!amount.ok}
                    onChange={(e) => setAmountSats(e.target.value)}
                  />
                  {!amount.ok ? <div role="alert" style={{ color: '#ff8c8c', fontSize: '0.78em', marginTop: '0.25em' }}>{amount.error}</div> : null}
                </Form.Field>
                <Form.Field>
                  <label style={fieldLabel}>Label (optional)</label>
                  <Input size="small" maxLength={64} value={label} onChange={(e) => setLabel(e.target.value)} />
                </Form.Field>
              </Form.Group>
            </Form>
            <Button.Group size="mini" fluid widths={3}>
              <Button inverted color="grey" type="button" onClick={() => onCopy(shownAddress, 'Address')}>
                <Icon name="copy" /> Address
              </Button>
              <Button inverted color="grey" type="button" disabled={!uri} onClick={() => onCopy(uri, 'Payment request')}>
                <Icon name="linkify" /> Request
              </Button>
              <Button
                inverted
                color="green"
                type="button"
                disabled={gap >= GAP_LIMIT}
                title={gap >= GAP_LIMIT ? `${GAP_LIMIT} unused addresses in a row: show one of them again` : undefined}
                onClick={() => void handleNewAddress()}
              >
                <Icon name="plus" /> New address
              </Button>
            </Button.Group>
            {addressError ? <Message size="tiny" warning style={{ marginTop: '0.5em' }}><p>{addressError}</p></Message> : null}
          </>
        ) : (
          <p style={mutedText}>Could not derive an address for this account.</p>
        )}
      </Segment>

      {book && unlocked && account ? (
        <Segment inverted style={{ ...darkPanel, marginTop: '1em' }}>
          <h4 style={{ margin: '0 0 0.5em', color: 'white', fontSize: '0.95em' }}>
            Addresses
            {usedLoading ? <Loader active inline size="mini" style={{ marginLeft: '0.5em' }} /> : null}
          </h4>
          <p style={{ ...mutedText, marginTop: 0 }}>Every receive address Passport has shown for this account. Pick one to show it again.</p>
          <List divided inverted selection size="small" aria-label="Receive addresses" style={{ maxHeight: '16em', overflowY: 'auto' }}>
            {book.receive.map((r) => {
              const address = deriveWalletAddress(xpub, account.network, 0, r.index) || r.address;
              return (
                <List.Item key={r.index} active={r.index === shownIndex} onClick={() => { pinned.current = r.index !== lastReceiveIndex(book); setShownIndex(r.index); }}>
                  <List.Content>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5em' }}>
                      <span style={{ fontFamily: 'monospace', fontSize: '0.85em' }}>#{r.index}</span>
                      <code style={{ fontSize: '0.8em', color: 'rgba(255,255,255,0.85)' }}>{truncate(address, 12, 8)}</code>
                      {used.has(address) ? <Label size="mini" color="green" style={{ marginLeft: 'auto' }}>received</Label> : null}
                    </div>
                    <div style={{ ...mutedText, fontSize: '0.72em', marginTop: '0.15em' }}>{new Date(r.at).toLocaleString()}</div>
                  </List.Content>
                </List.Item>
              );
            })}
          </List>
        </Segment>
      ) : null}

      <Button inverted color="grey" fluid style={{ marginTop: '1em' }} content="Back" onClick={onBack} />
    </div>
  );
}
