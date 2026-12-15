'use strict';

/**
 * Send: pay an address or a `bitcoin:` payment request (BIP21) from this
 * account, signed in Passport.
 *
 * 1. Edit: recipient (address or `bitcoin:` URI), amount or send max, fee
 *    rate, and coins (automatic largest-first, or chosen by hand).
 * 2. Review: every input and output, the fee, and what the request said,
 *    before anything is signed.
 * 3. Sign and broadcast: keys derived from the master sign the PSBT; the
 *    node checks it (`testmempoolaccept`) and relays it
 *    (`BroadcastSignedTransaction`). A node that refuses leaves the signed
 *    transaction to copy and broadcast elsewhere. A relay with no clear
 *    answer is shown as unknown, with the txid, since it may have gone out.
 *
 * A review belongs to the wallet, node, and coin list it was made with:
 * changing any of them sends the user back to edit. The change index is
 * claimed in the address book at signing, in one transaction, so two pages
 * never sign with the same change address. Coins of a payment that went out
 * (or may have) are held until the chain shows them spent.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Checkbox, Form, Icon, Input, Label, List, Loader, Message, Segment, Table, TextArea } from 'semantic-ui-react';
import {
  deriveWalletAddress,
  fetchFeeRate,
  fetchWalletUtxos,
  formatSats,
  relaySignedTransaction,
  testTransaction,
  type FabricBitcoinHttpOpts
} from '../fabric/bitcoinService';
import {
  btcAmount,
  parseBitcoinUri,
  parseSatsInput,
  planPayment,
  readWalletUtxos,
  signPayment,
  utxoId,
  type BitcoinPaymentRequest,
  type PaymentPlan,
  type SignedPayment,
  type WalletUtxo
} from '../fabric/bitcoinPayment';
import {
  ADDRESS_SCAN_LIMIT,
  addPendingSpend,
  claimChangeIndex,
  loadAddressBook,
  peekChangeIndex,
  prunePendingSpends,
  reservedCoins,
  updateAddressBook,
  walletIdFor,
  type WalletAddressBook
} from '../utils/walletAddressBook';
import { swallowNonFatal } from '../utils/nonFatal';
import type { VaultIdentity } from '../utils/passportVault';
import { darkPanel, mutedText, truncate } from './BitcoinReceivePage';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../utils/loadFabricPassport');

const fieldLabel: React.CSSProperties = { color: 'rgba(255,255,255,0.7)', fontSize: '0.85em' };

type Stage = 'edit' | 'review' | 'signed' | 'sent' | 'unknown';

export interface BitcoinSendPageProps {
  account: VaultIdentity | null;
  master: string | null;
  hubBase: string | null;
  nodeProblem: string | null;
  httpOpts: FabricBitcoinHttpOpts;
  /** A `bitcoin:` URI or address to start from (a link Passport was asked to pay). */
  initialRequest?: string | null;
  onCopy: (text: string, label: string) => void;
  onSent: () => void;
  onBack: () => void;
}

const STAGE_TITLES: Record<Stage, string> = {
  edit: 'Send', review: 'Review payment', signed: 'Payment signed', sent: 'Payment sent', unknown: 'Payment may have been sent'
};

const STRATEGY_LABELS: Record<PaymentPlan['strategy'], string> = {
  exact: 'automatic, exact match (no change)',
  'largest-first': 'automatic, largest first',
  manual: 'chosen',
  max: 'everything'
};

/** One past the highest change index the node shows holding coins. */
function usedChangeIndex (utxos: WalletUtxo[] | null): number {
  return (utxos || []).filter((u) => u.chain === 1 && u.index != null).reduce((n, u) => Math.max(n, (u.index as number) + 1), 0);
}

function ReviewTable ({ rows, label }: { rows: Array<[string, React.ReactNode]>; label: string }) {
  return (
    <Table inverted compact size="small" definition aria-label={label} style={{ background: '#1f2022' }}>
      <Table.Body>
        {rows.map(([k, v]) => (
          <Table.Row key={k}>
            <Table.Cell style={{ width: '32%', fontSize: '0.85em' }}>{k}</Table.Cell>
            <Table.Cell style={{ wordBreak: 'break-all', fontSize: '0.88em' }}>{v}</Table.Cell>
          </Table.Row>
        ))}
      </Table.Body>
    </Table>
  );
}

export default function BitcoinSendPage (props: BitcoinSendPageProps) {
  const { account, master, hubBase, nodeProblem, httpOpts, initialRequest, onCopy, onSent, onBack } = props;
  const network = account ? account.network : 'regtest';
  const pair = account ? `${account.network}:${account.account}` : '';
  const xpub = account && master ? account.wallet.segwit.xpub : '';
  const wallet = account ? walletIdFor(account.wallet.segwit.xpub) : '';
  const token = httpOpts && httpOpts.xpubQueryToken ? String(httpOpts.xpubQueryToken) : '';
  // Everything a coin list and a review depend on.
  const context = `${pair}|${wallet}|${hubBase || ''}|${nodeProblem || ''}|${token}`;
  const derive = useCallback((chain: number, index: number) => (xpub ? deriveWalletAddress(xpub, network, chain, index) : null), [xpub, network]);

  const [stage, setStage] = useState<Stage>('edit');
  const [payTo, setPayTo] = useState(initialRequest || '');
  const [amountSats, setAmountSats] = useState('');
  const [sendMax, setSendMax] = useState(false);
  const [feeRate, setFeeRate] = useState('');
  const [feeHint, setFeeHint] = useState<string | null>(null);
  const [utxos, setUtxos] = useState<WalletUtxo[] | null>(null);
  const [utxoError, setUtxoError] = useState<string | null>(null);
  const [utxoLoading, setUtxoLoading] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [book, setBook] = useState<WalletAddressBook | null>(null);
  const [plan, setPlan] = useState<PaymentPlan | null>(null);
  const [changeIndex, setChangeIndex] = useState<number | null>(null);
  /** `context` and coin list the review was made with. */
  const [reviewedFor, setReviewedFor] = useState<{ context: string; utxos: WalletUtxo[] | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [signed, setSigned] = useState<SignedPayment | null>(null);
  const [relayError, setRelayError] = useState<string | null>(null);

  const parsed = useMemo(() => (payTo.trim() ? parseBitcoinUri(payTo, network) : null), [payTo, network]);
  const request: BitcoinPaymentRequest | null = parsed && parsed.ok ? parsed : null;

  // A request with an amount fills the amount in.
  useEffect(() => {
    if (request && request.amountSats != null) {
      setAmountSats(String(request.amountSats));
      setSendMax(false);
    }
  }, [request && request.uri]);

  // Only the latest coin request may update this page; one for another wallet or node is dropped.
  const coinRequest = useRef(0);
  const contextRef = useRef(context);
  contextRef.current = context;

  const loadCoins = useCallback(async () => {
    const ticket = ++coinRequest.current;
    const startedFor = context;
    const current = () => ticket === coinRequest.current && startedFor === contextRef.current;
    if (!hubBase || !xpub || !account || nodeProblem) {
      setUtxoLoading(false);
      return;
    }
    setUtxoLoading(true);
    setUtxoError(null);
    try {
      const rows = await fetchWalletUtxos(hubBase, xpub, account.network, { ...httpOpts, standardXpub: account.wallet.standard.xpub });
      if (!current()) return;
      const coins = readWalletUtxos(rows, account.network);
      setUtxos(coins);
      setSelected((prev) => prev.filter((id) => coins.some((u) => utxoId(u) === id && u.spendable)));
      // Coins the chain now shows spent (or that waited too long) are no longer held.
      const unspent = new Set(coins.map(utxoId));
      const next = await updateAddressBook(pair, wallet, (b) => {
        const pruned = prunePendingSpends(b, unspent);
        return pruned === b ? null : pruned;
      });
      if (current()) setBook(next);
    } catch (err: unknown) {
      if (!current()) return;
      setUtxoError(err instanceof Error ? err.message : String(err));
      setUtxos([]);
    } finally {
      if (current()) setUtxoLoading(false);
    }
  }, [context, xpub]);

  // A new wallet or node: forget the old coins and any review made with them.
  useEffect(() => {
    setUtxos(null);
    setSelected([]);
    setUtxoError(null);
    void loadCoins();
  }, [loadCoins]);

  useEffect(() => {
    let cancelled = false;
    setBook(null);
    if (!pair || !xpub) return;
    loadAddressBook(pair, wallet, derive).then((b) => { if (!cancelled) setBook(b); }, (err: unknown) => swallowNonFatal('send-address-book', err));
    return () => { cancelled = true; };
  }, [pair, wallet, xpub]);

  // A review made for another wallet, node, or coin list cannot be signed.
  useEffect(() => {
    if (stage !== 'review' || !reviewedFor) return;
    if (reviewedFor.context !== context || reviewedFor.utxos !== utxos || nodeProblem) {
      setStage('edit');
      setPlan(null);
      setChangeIndex(null);
      setReviewedFor(null);
      setError(nodeProblem || 'The wallet, node, or coins changed since you reviewed this payment. Review it again.');
    }
  }, [context, utxos, nodeProblem, stage, reviewedFor]);

  useEffect(() => {
    let cancelled = false;
    if (!hubBase || nodeProblem) return;
    fetchFeeRate(hubBase, 6).then((rate) => {
      if (cancelled) return;
      const fallback = network === 'mainnet' ? 2 : 1;
      setFeeRate((prev) => prev || String(rate ?? fallback));
      setFeeHint(rate != null ? `The node estimates ${rate} sat/vB for about an hour.` : `The node has no fee estimate; ${fallback} sat/vB is a guess.`);
    });
    return () => { cancelled = true; };
  }, [hubBase, nodeProblem, network]);

  const held = useMemo(() => new Set(book ? reservedCoins(book) : []), [book]);
  const spendable = (utxos || []).filter((u) => u.spendable && !held.has(utxoId(u)));
  const spendableSats = spendable.reduce((n, u) => n + u.amountSats, 0);
  const amountInput = parseSatsInput(amountSats);
  const selectedSats = spendable.filter((u) => selected.includes(utxoId(u))).reduce((n, u) => n + u.amountSats, 0);

  const handleReview = () => {
    setError(null);
    if (!account || !xpub || !book) { setError('Unlock Passport to send.'); return; }
    if (!parsed || !parsed.ok) { setError(parsed && !parsed.ok ? parsed.error : 'Enter an address or a bitcoin: payment request.'); return; }
    if (nodeProblem) { setError(nodeProblem); return; }
    if (!sendMax && !amountInput.ok) { setError(amountInput.error); return; }
    const feeText = String(feeRate).trim();
    if (!/^\d+(\.\d+)?$/.test(feeText)) { setError('Enter the fee rate as a number of sat/vB.'); return; }
    const index = peekChangeIndex(book, usedChangeIndex(utxos));
    if (index >= ADDRESS_SCAN_LIMIT) { setError('This account has used every change address the node scans; use another account.'); return; }
    const changeAddress = deriveWalletAddress(xpub, network, 1, index);
    if (!changeAddress) { setError('Could not derive a change address.'); return; }
    const ownAddresses = book.receive.map((r) => deriveWalletAddress(xpub, network, 0, r.index) || r.address);
    const result = planPayment({
      network,
      utxos: utxos || [],
      selected,
      address: parsed.address,
      amountSats: sendMax ? null : (amountInput.ok ? amountInput.sats : null),
      sendMax,
      feeRate: Number(feeText),
      changeAddress,
      reserved: [...held],
      ownAddresses
    });
    if (!result.ok) { setError(result.error); return; }
    setPlan(result.plan);
    setChangeIndex(index);
    setReviewedFor({ context, utxos });
    setStage('review');
  };

  const handleSign = async () => {
    if (!plan || !master || !account || !book || changeIndex == null) return;
    if (!reviewedFor || reviewedFor.context !== context || reviewedFor.utxos !== utxos || nodeProblem) {
      setStage('edit');
      setError('The wallet, node, or coins changed since you reviewed this payment. Review it again.');
      return;
    }
    const node = hubBase;
    setBusy(true);
    setError(null);
    setRelayError(null);
    try {
      // Claim the reviewed change index against the latest book: if another
      // page used it meanwhile, nothing is signed and the payment is reviewed again.
      if (plan.changeSats > 0) {
        let stale = false;
        const next = await updateAddressBook(pair, wallet, (b) => {
          const claimed = claimChangeIndex(b, changeIndex, usedChangeIndex(utxos));
          if (!claimed) stale = true;
          return claimed;
        });
        setBook(next);
        if (stale) {
          setStage('edit');
          setPlan(null);
          setError('Another payment used this change address. Review the payment again.');
          return;
        }
      }
      const derived = core.accountKeys.deriveAccount(master, { account: account.account, network: account.network });
      const payment = signPayment(plan, master, { segwit: derived.wallet.segwit.path, standard: derived.wallet.standard.path });
      setSigned(payment);
      if (!node) {
        setRelayError('No Fabric node is active, so Passport cannot broadcast it.');
        setStage('signed');
        return;
      }
      const check = await testTransaction(node, payment.hex).catch((err: unknown) => {
        swallowNonFatal('send-testmempoolaccept', err);
        return null;
      });
      if (check && !check.allowed) {
        setRelayError(`The node would not accept it: ${check.reason}.`);
        setStage('signed');
        return;
      }
      const relayed = await relaySignedTransaction(node, payment.hex);
      if (!relayed.ok && relayed.outcome === 'rejected') {
        setRelayError(`The node did not broadcast it: ${relayed.error}`);
        setStage('signed');
        return;
      }
      // Sent, or maybe sent: hold its coins so the next payment does not spend them again.
      const outcome = relayed.ok ? 'sent' : 'unknown';
      const held = await updateAddressBook(pair, wallet, (b) => addPendingSpend(b, { txid: payment.txid, inputs: plan.inputs.map(utxoId), outcome }));
      setBook(held);
      if (!relayed.ok) {
        setRelayError(relayed.error);
        setStage('unknown');
        return;
      }
      setStage('sent');
      onSent();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleCoin = (u: WalletUtxo) => {
    const id = utxoId(u);
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : prev.concat(id)));
  };

  const header = (
    <h3 style={{ margin: '0 0 0.75em', color: 'white', fontSize: '1.05em' }}>
      <Icon name="send" style={{ marginRight: '0.35em' }} />
      {STAGE_TITLES[stage]}
    </h3>
  );

  if (!account) return <div>{header}<p style={mutedText}>No account.</p></div>;

  if (stage === 'review' && plan) {
    const recipient = plan.outputs.find((o) => o.role === 'recipient');
    const change = plan.outputs.find((o) => o.role === 'change');
    return (
      <div className="fade-in" style={{ width: '100%' }}>
        {header}
        <Segment inverted style={darkPanel} aria-label="Payment review">
          <div style={{ textAlign: 'center', margin: '0.25em 0 0.75em' }}>
            <div style={{ fontSize: '1.5em', fontFamily: 'monospace', fontWeight: 'bold' }}>{formatSats(plan.sendSats)}</div>
            <div style={mutedText}>{btcAmount(plan.sendSats)} BTC to</div>
            <code style={{ wordBreak: 'break-all', fontSize: '0.85em' }}>{recipient ? recipient.address : ''}</code>
          </div>
          <ReviewTable label="Payment summary" rows={[
            ...(request && request.label ? [['Request from', request.label] as [string, React.ReactNode]] : []),
            ...(request && request.message ? [['Message', request.message] as [string, React.ReactNode]] : []),
            ...(request && request.amountSats != null && request.amountSats !== plan.sendSats
              ? [['Requested', <span key="r" style={{ color: '#f2711c' }}>{formatSats(request.amountSats)} (you are sending a different amount)</span>] as [string, React.ReactNode]]
              : []),
            ['Network fee', `${formatSats(plan.feeSats)} · ${plan.feeRate} sat/vB · ~${plan.vsize} vB`],
            ['Total', <strong key="t">{formatSats(plan.sendSats + plan.feeSats)}</strong>],
            ['Change', change ? `${formatSats(change.amountSats)} to ${truncate(change.address, 10, 6)} (change #${changeIndex})` : 'none'],
            ['Coins', `${plan.inputs.length} · ${STRATEGY_LABELS[plan.strategy]}`]
          ]} />
          <List divided inverted size="mini" aria-label="Inputs" style={{ marginTop: '0.5em' }}>
            {plan.inputs.map((u) => (
              <List.Item key={utxoId(u)}>
                <List.Content>
                  <span style={{ fontFamily: 'monospace' }}>{formatSats(u.amountSats)}</span>
                  <span style={{ ...mutedText, marginLeft: '0.5em' }}>{truncate(u.txid, 8, 4)}:{u.vout}</span>
                </List.Content>
              </List.Item>
            ))}
          </List>
          {request && (request.payjoin || request.lightning) ? (
            <Message size="tiny" info>
              <p>
                {request.payjoin ? 'The request offers Payjoin; Passport pays the address directly instead, which the request allows. ' : ''}
                {request.lightning ? 'It also offers a Lightning invoice, which Passport does not pay.' : ''}
              </p>
            </Message>
          ) : null}
          {plan.warnings.map((w) => (
            <Message key={w} size="tiny" warning><p>{w}</p></Message>
          ))}
          {error ? <Message size="small" negative><p>{error}</p></Message> : null}
          <Button.Group vertical fluid style={{ marginTop: '0.75em' }}>
            <Button
              color="green"
              type="button"
              icon="check"
              content="Sign and broadcast"
              loading={busy}
              disabled={busy || !master}
              onClick={() => void handleSign()}
            />
            <Button inverted color="grey" type="button" content="Edit" disabled={busy} onClick={() => { setStage('edit'); setError(null); }} />
          </Button.Group>
        </Segment>
      </div>
    );
  }

  if ((stage === 'sent' || stage === 'signed' || stage === 'unknown') && signed) {
    return (
      <div className="fade-in" style={{ width: '100%' }}>
        {header}
        <Segment inverted style={darkPanel} aria-label="Payment result">
          {stage === 'sent' ? (
            <Message size="small" positive>
              <Message.Header>Broadcast</Message.Header>
              <p>The Fabric node relayed your payment.</p>
            </Message>
          ) : null}
          {stage === 'unknown' ? (
            <Message size="small" warning>
              <Message.Header>Broadcast outcome unknown</Message.Header>
              <p>{relayError}</p>
              <p>
                The node may have sent this payment. Look up the transaction id below before paying again.
                Its coins stay held until the chain shows them spent.
              </p>
            </Message>
          ) : null}
          {stage === 'signed' ? (
            <Message size="small" warning>
              <Message.Header>Not broadcast</Message.Header>
              <p>{relayError}</p>
              <p>The transaction is signed. Copy it and broadcast it with another node or service, or go back without sending it.</p>
            </Message>
          ) : null}
          <ReviewTable label="Transaction" rows={[
            ['Transaction id', <code key="id">{signed.txid}</code>],
            ['Size', `${signed.vsize} vB`],
            ['Fee', `${formatSats(signed.feeSats)} · ${signed.feeRate} sat/vB`]
          ]} />
          {stage === 'signed' ? (
            <Form inverted>
              <TextArea readOnly rows={4} value={signed.hex} style={{ fontFamily: 'monospace', fontSize: '0.75em' }} />
            </Form>
          ) : null}
          <Button.Group size="mini" fluid widths={2} style={{ marginTop: '0.5em' }}>
            <Button inverted color="grey" type="button" onClick={() => onCopy(signed.txid, 'Transaction id')}>
              <Icon name="copy" /> Transaction id
            </Button>
            <Button inverted color="grey" type="button" onClick={() => onCopy(signed.hex, 'Signed transaction')}>
              <Icon name="copy" /> Signed transaction
            </Button>
          </Button.Group>
        </Segment>
        <Button inverted color="grey" fluid style={{ marginTop: '1em' }} content="Done" onClick={onBack} />
      </div>
    );
  }

  return (
    <div className="fade-in" style={{ width: '100%' }}>
      {header}
      <Segment inverted style={darkPanel} aria-label="Send form">
        <p style={{ ...mutedText, margin: '0 0 0.75em' }}>
          {account.name} · account #{account.account} on {account.network}
        </p>
        {!master ? <Message size="small"><p>Unlock Passport to send.</p></Message> : null}
        {nodeProblem ? <Message size="small" warning><p>{nodeProblem}</p></Message> : null}
        {!hubBase ? <Message size="small" warning><p>Choose a Fabric node in Settings to see your coins and send.</p></Message> : null}
        <Form inverted>
          <Form.Field>
            <label style={fieldLabel}>Pay to</label>
            <TextArea
              rows={2}
              placeholder="Address or bitcoin: payment request"
              value={payTo}
              onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setPayTo(e.target.value)}
              style={{ fontFamily: 'monospace', fontSize: '0.85em' }}
            />
          </Form.Field>
          {parsed && !parsed.ok ? <Message size="tiny" negative><p>{parsed.error}</p></Message> : null}
          {request && (request.label || request.message || request.amountSats != null || request.payjoin) ? (
            <Segment inverted size="tiny" style={{ background: '#1f2022', padding: '0.6em' }} aria-label="Payment request">
              <div style={{ ...mutedText, marginBottom: '0.25em' }}>Payment request</div>
              {request.label ? <div><strong>{request.label}</strong></div> : null}
              {request.message ? <div style={{ fontSize: '0.88em' }}>{request.message}</div> : null}
              {request.amountSats != null ? <div style={{ fontFamily: 'monospace' }}>{formatSats(request.amountSats)} ({btcAmount(request.amountSats)} BTC)</div> : null}
              {request.payjoin ? <Label size="mini" style={{ marginTop: '0.35em' }}>Payjoin offered</Label> : null}
            </Segment>
          ) : null}
          <Form.Group widths="equal" style={{ marginBottom: '0.5em' }}>
            <Form.Field>
              <label style={fieldLabel}>Amount (sats)</label>
              <Input
                type="number"
                min={1}
                size="small"
                value={sendMax ? '' : amountSats}
                placeholder={sendMax ? 'everything' : '1000'}
                disabled={sendMax}
                error={!sendMax && !amountInput.ok}
                onChange={(e) => setAmountSats(e.target.value)}
              />
              {!sendMax && !amountInput.ok ? <div role="alert" style={{ color: '#ff8c8c', fontSize: '0.78em', marginTop: '0.25em' }}>{amountInput.error}</div> : null}
            </Form.Field>
            <Form.Field>
              <label style={fieldLabel}>Fee rate (sat/vB)</label>
              <Input type="number" min={1} step="any" size="small" value={feeRate} onChange={(e) => setFeeRate(e.target.value)} />
            </Form.Field>
          </Form.Group>
          <Checkbox
            toggle
            label={<label style={fieldLabel}>Send max ({selected.length ? 'all chosen coins' : 'every coin'}, no change)</label>}
            checked={sendMax}
            onChange={(_, d) => setSendMax(!!d.checked)}
          />
          {feeHint ? <p style={{ ...mutedText, margin: '0.5em 0 0' }}>{feeHint}</p> : null}
        </Form>
      </Segment>

      <Segment inverted style={{ ...darkPanel, marginTop: '1em' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h4 style={{ margin: 0, color: 'white', fontSize: '0.95em' }}>Coins</h4>
          <Button size="mini" inverted color="grey" icon="refresh" loading={utxoLoading} title="Refresh coins" aria-label="Refresh coins" onClick={() => void loadCoins()} />
        </div>
        <p style={{ ...mutedText, margin: '0.35em 0 0.5em' }}>
          {selected.length
            ? `${selected.length} chosen · ${formatSats(selectedSats)}`
            : `Automatic · ${formatSats(spendableSats)} spendable`}
          {held.size ? ` · ${held.size} held for a pending payment` : ''}
          {selected.length ? <a href="#clear" style={{ marginLeft: '0.5em' }} onClick={(e) => { e.preventDefault(); setSelected([]); }}>clear</a> : null}
        </p>
        {utxoError ? <Message size="tiny" negative><p>{utxoError}</p></Message> : null}
        {utxos == null || (utxoLoading && !utxos.length) ? (
          hubBase && master && !nodeProblem ? <Loader active inline="centered" size="small" /> : null
        ) : utxos.length === 0 ? (
          <p style={mutedText}>No confirmed coins.</p>
        ) : (
          <List divided inverted size="small" aria-label="Coins" style={{ maxHeight: '16em', overflowY: 'auto' }}>
            {utxos.map((u) => (
              <List.Item key={utxoId(u)}>
                <List.Content>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5em' }}>
                    <Checkbox
                      aria-label={`Use coin ${utxoId(u)}`}
                      checked={selected.includes(utxoId(u))}
                      disabled={!u.spendable || held.has(utxoId(u))}
                      onChange={() => toggleCoin(u)}
                    />
                    <span style={{ fontFamily: 'monospace', fontWeight: 'bold' }}>{formatSats(u.amountSats)}</span>
                    {u.chain === 1 ? <Label size="mini">change</Label> : null}
                    {held.has(utxoId(u)) ? <Label size="mini" color="orange" title="Spent by a payment you sent that has not confirmed">pending</Label> : null}
                    {!u.spendable ? <Label size="mini" color="grey" title="Legacy (P2PKH) coins are not spent from Passport yet">legacy</Label> : null}
                    <span style={{ ...mutedText, marginLeft: 'auto', fontSize: '0.72em' }}>{u.height ? `block ${u.height}` : 'unconfirmed'}</span>
                  </div>
                  <div style={{ ...mutedText, fontSize: '0.72em', marginTop: '0.15em' }}>
                    <code>{u.address ? truncate(u.address, 10, 6) : truncate(u.scriptPubKey, 8, 6)}</code>
                    {' · '}<code>{truncate(u.txid, 8, 4)}:{u.vout}</code>
                    {u.index != null ? ` · ${u.chain === 1 ? 'change' : 'receive'} #${u.index}` : ''}
                  </div>
                </List.Content>
              </List.Item>
            ))}
          </List>
        )}
      </Segment>

      {error ? <Message size="small" negative onDismiss={() => setError(null)}><p>{error}</p></Message> : null}
      <Button.Group vertical fluid style={{ marginTop: '1em' }}>
        <Button
          primary
          type="button"
          icon="eye"
          content="Review payment"
          disabled={!master || !hubBase || !!nodeProblem || !utxos || !book || !payTo.trim() || (!sendMax && !amountInput.ok)}
          onClick={handleReview}
        />
        <Button inverted color="grey" type="button" content="Back" onClick={onBack} />
      </Button.Group>
    </div>
  );
}
