'use strict';

/**
 * Receive: the account's current receive address as a QR code (a BIP21
 * `bitcoin:` URI, with an optional amount and label), and every address
 * Passport has handed out for this account, newest first.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Button, Form, Icon, Input, Label, List, Loader, Message, Segment } from 'semantic-ui-react';
import { deriveWalletAddress, fetchTransactionHistory, fetchWalletUtxos, type FabricBitcoinHttpOpts } from '../fabric/bitcoinService';
import { buildBitcoinUri, readWalletUtxos } from '../fabric/bitcoinPayment';
import { encodeQr, qrSvgPath } from '../fabric/qrCode';
import {
  issueReceive,
  lastReceiveIndex,
  loadAddressBook,
  saveAddressBook,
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
  const [book, setBook] = useState<WalletAddressBook | null>(null);
  const [shownIndex, setShownIndex] = useState<number | null>(null);
  const [amountSats, setAmountSats] = useState('');
  const [label, setLabel] = useState('');
  const [used, setUsed] = useState<Set<string>>(new Set());
  const [usedLoading, setUsedLoading] = useState(false);

  // Load this account's address book; the first visit hands out index 0.
  useEffect(() => {
    let cancelled = false;
    setBook(null);
    setShownIndex(null);
    if (!pair || !xpub || !account) return;
    loadAddressBook(pair).then(async (loaded) => {
      let next = loaded;
      if (lastReceiveIndex(next) < 0) {
        const address = deriveWalletAddress(xpub, account.network, 0, 0);
        if (address) {
          next = issueReceive(next, 0, address);
          await saveAddressBook(next);
        }
      }
      if (cancelled) return;
      setBook(next);
      setShownIndex(lastReceiveIndex(next));
    }).catch((err: unknown) => swallowNonFatal('receive-address-book', err));
    return () => { cancelled = true; };
  }, [pair, xpub]);

  useEffect(() => {
    if (shownIndex != null && onIndexChange) onIndexChange(shownIndex);
  }, [shownIndex]);

  // Which handed-out addresses have received coins (history + current coins).
  useEffect(() => {
    let cancelled = false;
    if (!hubBase || !xpub || !account || nodeProblem) return;
    setUsedLoading(true);
    const opts = { ...httpOpts, standardXpub: account.wallet.standard.xpub };
    Promise.allSettled([
      fetchTransactionHistory(hubBase, xpub, account.network, 100, opts),
      fetchWalletUtxos(hubBase, xpub, account.network, opts)
    ]).then(([txs, utxos]) => {
      if (cancelled) return;
      const seen = new Set<string>();
      if (txs.status === 'fulfilled') txs.value.forEach((t) => { if (t.address) seen.add(t.address); });
      if (utxos.status === 'fulfilled') readWalletUtxos(utxos.value, account.network).forEach((u) => { if (u.address) seen.add(u.address); });
      setUsed(seen);
    }).finally(() => { if (!cancelled) setUsedLoading(false); });
    return () => { cancelled = true; };
  }, [hubBase, xpub, nodeProblem]);

  const shownAddress = account && xpub && shownIndex != null ? deriveWalletAddress(xpub, account.network, 0, shownIndex) : null;
  const amount = Number.parseInt(amountSats, 10);
  const uri = shownAddress
    ? buildBitcoinUri({ address: shownAddress, amountSats: Number.isSafeInteger(amount) && amount > 0 ? amount : null, label: label.trim() || null })
    : '';

  const handleNewAddress = async () => {
    if (!book || !account || !xpub) return;
    const index = lastReceiveIndex(book) + 1;
    const address = deriveWalletAddress(xpub, account.network, 0, index);
    if (!address) return;
    const next = issueReceive(book, index, address);
    setBook(next);
    setShownIndex(index);
    try {
      await saveAddressBook(next);
    } catch (err: unknown) {
      swallowNonFatal('receive-address-save', err);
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
            <QrImage text={uri} label={`QR code for ${uri}`} />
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
                    onChange={(e) => setAmountSats(e.target.value)}
                  />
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
              <Button inverted color="grey" type="button" onClick={() => onCopy(uri, 'Payment request')}>
                <Icon name="linkify" /> Request
              </Button>
              <Button inverted color="green" type="button" onClick={() => void handleNewAddress()}>
                <Icon name="plus" /> New address
              </Button>
            </Button.Group>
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
                <List.Item key={r.index} active={r.index === shownIndex} onClick={() => setShownIndex(r.index)}>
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
