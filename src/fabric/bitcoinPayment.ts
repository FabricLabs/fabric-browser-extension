'use strict';

/**
 * Payments from a Passport account wallet, signed in the extension.
 *
 * - `bitcoin:` URIs (BIP21): address, `amount` (BTC), `label`, `message`;
 *   `pj` (BIP78 Payjoin) and `lightning` are shown but not used, which BIP21
 *   allows; an unknown `req-` parameter refuses the URI, as BIP21 requires.
 * - Coins: the account's unspent outputs as the Fabric node's xpub scan
 *   reports them (`POST /services/bitcoin/xpub/utxos`). Each carries its
 *   descriptor, whose key origin gives the derivation path to sign with.
 * - A plan picks coins (the user's, or largest first), adds change back to
 *   the account's change chain (`…/1/i`), and prices it at a fee rate. The
 *   screen shows the plan before anything is signed.
 * - Signing derives each input's key from the master, checks it against the
 *   coin's script, signs a PSBT, and finalizes it. Only native SegWit
 *   (P2WPKH) coins are spent here.
 */

import { BIP32Factory } from 'bip32';
import * as ecc from 'tiny-secp256k1';
import * as bitcoin from 'bitcoinjs-lib';

bitcoin.initEccLib(ecc);
const bip32 = BIP32Factory(ecc);

const SATS_PER_BTC = 100_000_000;
const MAX_SATS = 21_000_000 * SATS_PER_BTC;
/** Change below this is left to the fee (P2WPKH dust at 3 sat/vB). */
export const DUST_SATS = 294;
/** Largest fee rate accepted without a second look, sat/vB. */
export const MAX_FEE_RATE = 1000;
/** A fee above this share of the amount sent is flagged. */
const HIGH_FEE_SHARE = 0.1;

export function bitcoinNetwork (name: string): bitcoin.networks.Network {
  const n = String(name || 'regtest').toLowerCase();
  if (n === 'mainnet' || n === 'main' || n === 'bitcoin') return bitcoin.networks.bitcoin;
  if (n.startsWith('testnet') || n === 'signet' || n === 'test') return bitcoin.networks.testnet;
  return bitcoin.networks.regtest;
}

/** Output script for `address` on `network`, or null when it is not one. */
export function addressScript (address: string, network: string): Buffer | null {
  try {
    return Buffer.from(bitcoin.address.toOutputScript(String(address || '').trim(), bitcoinNetwork(network)));
  } catch (_) {
    return null;
  }
}

/** Address of an output script, or null (OP_RETURN, bare scripts). */
export function scriptAddress (script: Buffer | string, network: string): string | null {
  try {
    const bytes = typeof script === 'string' ? Buffer.from(script, 'hex') : script;
    return bitcoin.address.fromOutputScript(bytes, bitcoinNetwork(network));
  } catch (_) {
    return null;
  }
}

/** "0.001" from 100000 sats: BTC with trailing zeros trimmed. */
export function btcAmount (sats: number): string {
  const n = Math.round(Number(sats));
  if (!Number.isSafeInteger(n) || n < 0) return '0';
  const whole = Math.floor(n / SATS_PER_BTC);
  const frac = String(n % SATS_PER_BTC).padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

/** Sats from a BIP21 `amount` (decimal BTC, at most 8 places, no exponent), or null. */
export function parseBtcAmount (value: string): number | null {
  const v = String(value || '').trim();
  const m = /^(\d+)(?:\.(\d{0,8}))?$/.exec(v);
  if (!m) return null;
  const sats = Number(m[1]) * SATS_PER_BTC + Number((m[2] || '').padEnd(8, '0') || 0);
  return Number.isSafeInteger(sats) && sats > 0 && sats <= MAX_SATS ? sats : null;
}

export interface BitcoinPaymentRequest {
  address: string;
  amountSats: number | null;
  label: string | null;
  message: string | null;
  /** BIP78 endpoint, when the request offers Payjoin (shown, not used). */
  payjoin: string | null;
  /** BOLT11 invoice offered beside it (shown, not used). */
  lightning: string | null;
  /** Other optional parameters, as given. */
  extra: Record<string, string>;
  /** The URI as entered, trimmed. */
  uri: string;
}

export type ParsedBitcoinRequest = ({ ok: true } & BitcoinPaymentRequest) | { ok: false; error: string };

function decodeParam (value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, '%20'));
  } catch (_) {
    return value;
  }
}

/**
 * Read a `bitcoin:` URI (or a bare address) for `network`.
 * An address for another network is refused.
 */
export function parseBitcoinUri (text: string, network: string): ParsedBitcoinRequest {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, error: 'Enter an address or a bitcoin: payment request.' };
  let body = raw;
  const scheme = /^bitcoin:/i.exec(raw);
  if (scheme) body = raw.slice(scheme[0].length).replace(/^\/\//, '');
  const q = body.indexOf('?');
  let address = (q >= 0 ? body.slice(0, q) : body).trim();
  const query = q >= 0 ? body.slice(q + 1) : '';
  // QR codes often carry bech32 in upper case; bech32 is case-insensitive, base58 is not.
  if (/^(BC|TB|BCRT)1[02-9AC-HJ-NP-Z]+$/.test(address)) address = address.toLowerCase();
  if (!address) return { ok: false, error: 'The payment request has no address.' };
  if (!addressScript(address, network)) {
    const other = ['mainnet', 'testnet', 'regtest'].find((n) => n !== network && addressScript(address, n));
    return {
      ok: false,
      error: other
        ? `That address is for ${other === 'testnet' ? 'testnet or signet' : other}, but this account is on ${network}.`
        : 'That is not a valid Bitcoin address.'
    };
  }
  const out: BitcoinPaymentRequest = {
    address,
    amountSats: null,
    label: null,
    message: null,
    payjoin: null,
    lightning: null,
    extra: {},
    uri: raw
  };
  const seen = new Set<string>();
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const key = decodeParam(eq >= 0 ? pair.slice(0, eq) : pair).toLowerCase();
    const value = decodeParam(eq >= 0 ? pair.slice(eq + 1) : '');
    if (seen.has(key)) return { ok: false, error: `The payment request repeats "${key}".` };
    seen.add(key);
    switch (key) {
      case 'amount': {
        const sats = parseBtcAmount(value);
        if (sats == null) return { ok: false, error: `The payment request's amount "${value}" is not a Bitcoin amount.` };
        out.amountSats = sats;
        break;
      }
      case 'label': out.label = value.slice(0, 200); break;
      case 'message': out.message = value.slice(0, 500); break;
      case 'pj': out.payjoin = value; break;
      case 'pjos': out.extra[key] = value; break;
      case 'lightning': out.lightning = value; break;
      default:
        if (key.startsWith('req-')) {
          return { ok: false, error: `The payment request requires "${key.slice(4)}", which Passport does not support, so it cannot pay it.` };
        }
        out.extra[key] = value;
    }
  }
  return { ok: true, ...out };
}

/** A `bitcoin:` URI for receiving. */
export function buildBitcoinUri (request: { address: string; amountSats?: number | null; label?: string | null; message?: string | null }): string {
  const params: string[] = [];
  if (request.amountSats != null && request.amountSats > 0) params.push(`amount=${btcAmount(request.amountSats)}`);
  if (request.label) params.push(`label=${encodeURIComponent(request.label)}`);
  if (request.message) params.push(`message=${encodeURIComponent(request.message)}`);
  return `bitcoin:${request.address}${params.length ? `?${params.join('&')}` : ''}`;
}

export interface WalletUtxo {
  txid: string;
  vout: number;
  amountSats: number;
  scriptPubKey: string;
  height: number | null;
  /** Which account xpub found it: `segwit` (`m/84'`) or `standard` (`m/44'`). */
  account: 'segwit' | 'standard';
  script: 'wpkh' | 'pkh';
  desc: string;
  /** From the descriptor's key origin: chain (0 receive, 1 change) and index. */
  chain: number | null;
  index: number | null;
  /** Public key the descriptor names (hex), when it names one. */
  pubkey: string | null;
  address: string | null;
  /** Whether this screen can spend it (native SegWit with a known path). */
  spendable: boolean;
}

/** `[fingerprint/…/chain/index]pubkey` from a scanned descriptor. */
export function descriptorPath (desc: string): { chain: number; index: number; pubkey: string | null } | null {
  const m = /\[([0-9a-f]{8})((?:\/\d+['h]?)*)\]([0-9a-f]{66})?/i.exec(String(desc || ''));
  if (!m) return null;
  const steps = m[2].split('/').filter(Boolean);
  if (steps.length < 2) return null;
  const tail = steps.slice(-2);
  if (tail.some((s) => /['h]$/.test(s))) return null;
  const chain = Number(tail[0]);
  const index = Number(tail[1]);
  if ((chain !== 0 && chain !== 1) || !Number.isSafeInteger(index)) return null;
  return { chain, index, pubkey: m[3] ? m[3].toLowerCase() : null };
}

/** Normalize the node's UTXO rows. */
export function readWalletUtxos (rows: unknown, network: string): WalletUtxo[] {
  if (!Array.isArray(rows)) return [];
  const out: WalletUtxo[] = [];
  for (const r of rows as Array<Record<string, unknown>>) {
    const txid = String(r && r.txid || '').toLowerCase();
    const vout = Number(r && r.vout);
    const sats = r && r.amountSats != null ? Number(r.amountSats) : Math.round(Number(r && r.amount || 0) * SATS_PER_BTC);
    const spk = String(r && r.scriptPubKey || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isInteger(vout) || vout < 0 || !Number.isSafeInteger(sats) || sats <= 0 || !/^([0-9a-f]{2})+$/.test(spk)) continue;
    const desc = String(r.desc || '');
    const script = r.script === 'pkh' || /^pkh\(/i.test(desc) ? 'pkh' : 'wpkh';
    const path = descriptorPath(desc);
    const isP2wpkh = /^0014[0-9a-f]{40}$/.test(spk);
    out.push({
      txid,
      vout,
      amountSats: sats,
      scriptPubKey: spk,
      height: Number.isInteger(Number(r.height)) && Number(r.height) > 0 ? Number(r.height) : null,
      account: r.account === 'standard' ? 'standard' : 'segwit',
      script,
      desc,
      chain: path ? path.chain : null,
      index: path ? path.index : null,
      pubkey: path ? path.pubkey : null,
      address: scriptAddress(spk, network),
      spendable: script === 'wpkh' && isP2wpkh && !!path
    });
  }
  return out.sort((a, b) => b.amountSats - a.amountSats);
}

export function utxoId (u: { txid: string; vout: number }): string {
  return `${u.txid}:${u.vout}`;
}

export interface PlannedOutput {
  address: string;
  amountSats: number;
  role: 'recipient' | 'change';
}

export interface PaymentPlan {
  network: string;
  inputs: WalletUtxo[];
  outputs: PlannedOutput[];
  inputSats: number;
  sendSats: number;
  changeSats: number;
  feeSats: number;
  feeRate: number;
  vsize: number;
  /** Change too small to keep went to the fee. */
  dustToFee: number;
  sendMax: boolean;
  coinControl: boolean;
  warnings: string[];
}

export type PlanResult = { ok: true; plan: PaymentPlan } | { ok: false; error: string };

/** Estimated vsize of a P2WPKH-input transaction paying `scripts`. */
export function estimateVsize (inputs: number, outputScripts: Buffer[]): number {
  // 10.5 vbytes overhead (with segwit marker/flag), 68 per P2WPKH input (67.75 rounded up).
  const outs = outputScripts.reduce((n, s) => n + 8 + 1 + s.length, 0);
  return Math.ceil(10.5 + 68 * inputs + outs);
}

/**
 * Pick coins and work out change and fee.
 * @param opts.selected Coin ids (`txid:vout`) the user chose; none = automatic (largest first).
 * @param opts.sendMax Send everything in the chosen coins (all spendable coins when none chosen), no change.
 */
export function planPayment (opts: {
  network: string;
  utxos: WalletUtxo[];
  selected?: string[];
  address: string;
  amountSats: number | null;
  sendMax?: boolean;
  feeRate: number;
  changeAddress: string;
}): PlanResult {
  const { network } = opts;
  const recipient = addressScript(opts.address, network);
  if (!recipient) return { ok: false, error: 'Enter a valid address for this network.' };
  const feeRate = Number(opts.feeRate);
  if (!Number.isFinite(feeRate) || feeRate < 1) return { ok: false, error: 'The fee rate must be at least 1 sat/vB.' };
  if (feeRate > MAX_FEE_RATE) return { ok: false, error: `The fee rate is above ${MAX_FEE_RATE} sat/vB.` };
  const changeScript = addressScript(opts.changeAddress, network);
  if (!changeScript) return { ok: false, error: 'Could not derive a change address.' };

  const chosen = new Set((opts.selected || []).map((s) => s.toLowerCase()));
  const coinControl = chosen.size > 0;
  const spendable = opts.utxos.filter((u) => u.spendable);
  const pool = coinControl ? spendable.filter((u) => chosen.has(utxoId(u))) : spendable.slice().sort((a, b) => b.amountSats - a.amountSats);
  if (coinControl && pool.length !== chosen.size) return { ok: false, error: 'Some chosen coins cannot be spent here.' };
  if (!pool.length) return { ok: false, error: 'There are no coins to spend.' };

  const sendMax = !!opts.sendMax;
  const warnings: string[] = [];
  if (sendMax) {
    const inputSats = pool.reduce((n, u) => n + u.amountSats, 0);
    const vsize = estimateVsize(pool.length, [recipient]);
    const feeSats = Math.ceil(vsize * feeRate);
    const sendSats = inputSats - feeSats;
    if (sendSats < DUST_SATS) return { ok: false, error: 'After the fee there is nothing left to send.' };
    return {
      ok: true,
      plan: finish({ network, inputs: pool, outputs: [{ address: opts.address.trim(), amountSats: sendSats, role: 'recipient' }], inputSats, sendSats, changeSats: 0, feeSats, feeRate, vsize, dustToFee: 0, sendMax, coinControl, warnings })
    };
  }

  const amount = Number(opts.amountSats);
  if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, error: 'Enter an amount.' };
  if (amount < DUST_SATS) return { ok: false, error: `The amount is below the ${DUST_SATS}-sat dust limit.` };

  const inputs: WalletUtxo[] = [];
  let inputSats = 0;
  for (const u of pool) {
    if (!coinControl && inputSats >= amount + Math.ceil(estimateVsize(inputs.length, [recipient, changeScript]) * feeRate)) break;
    inputs.push(u);
    inputSats += u.amountSats;
  }
  const withChange = Math.ceil(estimateVsize(inputs.length, [recipient, changeScript]) * feeRate);
  const noChange = Math.ceil(estimateVsize(inputs.length, [recipient]) * feeRate);
  if (inputSats < amount + noChange) {
    const have = inputSats;
    return { ok: false, error: `Not enough funds: ${have.toLocaleString('en-US')} sats ${coinControl ? 'in the chosen coins' : 'available'}, ${(amount + noChange).toLocaleString('en-US')} needed with the fee.` };
  }
  const change = inputSats - amount - withChange;
  if (change >= DUST_SATS) {
    return {
      ok: true,
      plan: finish({
        network,
        inputs,
        outputs: [
          { address: opts.address.trim(), amountSats: amount, role: 'recipient' },
          { address: opts.changeAddress, amountSats: change, role: 'change' }
        ],
        inputSats,
        sendSats: amount,
        changeSats: change,
        feeSats: withChange,
        feeRate,
        vsize: estimateVsize(inputs.length, [recipient, changeScript]),
        dustToFee: 0,
        sendMax,
        coinControl,
        warnings
      })
    };
  }
  const fee = inputSats - amount;
  return {
    ok: true,
    plan: finish({
      network,
      inputs,
      outputs: [{ address: opts.address.trim(), amountSats: amount, role: 'recipient' }],
      inputSats,
      sendSats: amount,
      changeSats: 0,
      feeSats: fee,
      feeRate,
      vsize: estimateVsize(inputs.length, [recipient]),
      dustToFee: fee - noChange,
      sendMax,
      coinControl,
      warnings
    })
  };
}

function finish (plan: PaymentPlan): PaymentPlan {
  if (plan.feeSats > plan.sendSats * HIGH_FEE_SHARE) {
    plan.warnings.push(`The fee is ${Math.round((plan.feeSats / plan.sendSats) * 100)}% of the amount sent.`);
  }
  if (plan.dustToFee > 0) plan.warnings.push(`${plan.dustToFee} sats of change is too small to keep and goes to the fee.`);
  const unconfirmed = plan.inputs.filter((u) => u.height == null).length;
  if (unconfirmed) plan.warnings.push(`${unconfirmed} coin${unconfirmed === 1 ? ' is' : 's are'} not confirmed yet.`);
  return plan;
}

export interface SignedPayment {
  hex: string;
  txid: string;
  vsize: number;
  feeSats: number;
  feeRate: number;
}

/**
 * Sign a plan with keys derived from the master.
 * @param accountPaths BIP32 paths of the account xpubs (`segwit` `m/84'/B'/n'`, `standard` `m/44'/B'/n'`).
 */
export function signPayment (plan: PaymentPlan, master: string, accountPaths: { segwit: string; standard?: string }): SignedPayment {
  const network = bitcoinNetwork(plan.network);
  const root = bip32.fromBase58(String(master || ''), bitcoin.networks.bitcoin);
  const psbt = new bitcoin.Psbt({ network });
  const signers = plan.inputs.map((u) => {
    if (!u.spendable || u.chain == null || u.index == null) throw new Error(`Coin ${utxoId(u)} cannot be spent here.`);
    const path = u.account === 'standard' ? accountPaths.standard : accountPaths.segwit;
    if (!path) throw new Error(`No account path for coin ${utxoId(u)}.`);
    const node = root.derivePath(path).derive(u.chain).derive(u.index);
    const pubkey = Buffer.from(node.publicKey);
    const expected = Buffer.from(bitcoin.payments.p2wpkh({ pubkey, network }).output as Uint8Array).toString('hex');
    if (expected !== u.scriptPubKey) throw new Error(`Coin ${utxoId(u)} does not belong to this account's keys.`);
    if (u.pubkey && u.pubkey !== pubkey.toString('hex')) throw new Error(`Coin ${utxoId(u)} names another key.`);
    psbt.addInput({
      hash: u.txid,
      index: u.vout,
      sequence: 0xfffffffd, // signals replace-by-fee
      witnessUtxo: { script: Buffer.from(u.scriptPubKey, 'hex'), value: BigInt(u.amountSats) }
    });
    return node;
  });
  for (const o of plan.outputs) {
    const script = addressScript(o.address, plan.network);
    if (!script) throw new Error(`Invalid output address ${o.address}.`);
    psbt.addOutput({ script, value: BigInt(o.amountSats) });
  }
  signers.forEach((node, i) => {
    psbt.signInput(i, { publicKey: Buffer.from(node.publicKey), sign: (hash: Uint8Array) => Buffer.from(node.sign(hash)) } as any);
  });
  const ok = psbt.validateSignaturesOfAllInputs((pubkey: Uint8Array, msghash: Uint8Array, signature: Uint8Array) => ecc.verify(msghash, pubkey, signature));
  if (!ok) throw new Error('A signature did not verify.');
  psbt.finalizeAllInputs();
  const tx = psbt.extractTransaction();
  const outSats = plan.outputs.reduce((n, o) => n + o.amountSats, 0);
  const feeSats = plan.inputSats - outSats;
  if (feeSats !== plan.feeSats) throw new Error('The signed fee differs from the plan.');
  const vsize = tx.virtualSize();
  return { hex: tx.toHex(), txid: tx.getId(), vsize, feeSats, feeRate: Math.round((feeSats / vsize) * 100) / 100 };
}
