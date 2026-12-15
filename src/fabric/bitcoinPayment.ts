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
 * - A plan picks coins (the user's, or automatically: an exact no-change
 *   match first, else largest first; whole addresses at a time; confirmed
 *   before unconfirmed; never coins a pending payment holds or coins worth
 *   less than their fee), adds change to a fresh index on the account's
 *   change chain (`…/1/i`), and prices it at a fee rate. The screen shows the
 *   plan before anything is signed.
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
    const txid = String((r && r.txid) || '').toLowerCase();
    const vout = Number(r && r.vout);
    const sats = r && r.amountSats != null ? Number(r.amountSats) : Math.round(Number((r && r.amount) || 0) * SATS_PER_BTC);
    const spk = String((r && r.scriptPubKey) || '').toLowerCase();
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
  /**
   * How the coins were picked: `exact` (a set that pays without change),
   * `largest-first`, `manual` (coin control), or `max` (send everything).
   */
  strategy: 'exact' | 'largest-first' | 'manual' | 'max';
  warnings: string[];
}

export type PlanResult = { ok: true; plan: PaymentPlan } | { ok: false; error: string };

/** Vbytes one P2WPKH input adds (67.75, rounded up). */
export const P2WPKH_INPUT_VBYTES = 68;
/** Most branches the exact-match search walks before it gives up. */
const EXACT_MATCH_MAX_TRIES = 100_000;

/** Estimated vsize of a P2WPKH-input transaction paying `scripts`. */
export function estimateVsize (inputs: number, outputScripts: Buffer[]): number {
  // 10.5 vbytes overhead (with segwit marker/flag), 68 per P2WPKH input (67.75 rounded up).
  const outs = outputScripts.reduce((n, s) => n + 8 + 1 + s.length, 0);
  return Math.ceil(10.5 + P2WPKH_INPUT_VBYTES * inputs + outs);
}

function feeFor (inputs: number, outputScripts: Buffer[], feeRate: number): number {
  return Math.ceil(estimateVsize(inputs, outputScripts) * feeRate);
}

/**
 * Sats from a whole-sats form field. Blank is `null` (no amount). Anything but
 * digits is refused, so `1e3` or `1000e1` never becomes a different amount.
 */
export function parseSatsInput (value: string): { ok: true; sats: number | null } | { ok: false; error: string } {
  const v = String(value ?? '').trim();
  if (!v) return { ok: true, sats: null };
  if (!/^\d+$/.test(v)) return { ok: false, error: 'Enter the amount as a whole number of sats (digits only).' };
  const sats = Number(v);
  if (!Number.isSafeInteger(sats) || sats <= 0) return { ok: false, error: 'Enter an amount above zero.' };
  if (sats > MAX_SATS) return { ok: false, error: 'That is more than 21 million bitcoin.' };
  return { ok: true, sats };
}

/** Whether a coin is worth more than the fee to spend it at `feeRate`. */
export function isEconomical (coin: { amountSats: number }, feeRate: number): boolean {
  return coin.amountSats > Math.ceil(P2WPKH_INPUT_VBYTES * feeRate);
}

/**
 * Coins paid to one script. Automatic selection spends a group whole: coins
 * at a reused address leave together, so one payment never reveals the key
 * while leaving more coins behind it to be linked later.
 */
export interface CoinGroup {
  scriptPubKey: string;
  coins: WalletUtxo[];
  valueSats: number;
  /** Every coin in the group is confirmed. */
  confirmed: boolean;
}

export function groupByScript (coins: WalletUtxo[]): CoinGroup[] {
  const groups = new Map<string, CoinGroup>();
  for (const u of coins) {
    const g = groups.get(u.scriptPubKey) || {
      scriptPubKey: u.scriptPubKey, coins: [], valueSats: 0, confirmed: true
    };
    g.coins.push(u);
    g.valueSats += u.amountSats;
    if (u.height == null) g.confirmed = false;
    groups.set(u.scriptPubKey, g);
  }
  return [...groups.values()];
}

function effectiveValue (g: CoinGroup, feeRate: number): number {
  return g.valueSats - g.coins.length * P2WPKH_INPUT_VBYTES * feeRate;
}

/**
 * Exact match (branch and bound, as in Bitcoin Core): groups whose value after
 * their input fees lands in `[target, target + costOfChange]`, so the payment
 * needs no change output. The lowest excess wins; `null` when no set fits
 * within the search limit.
 */
export function selectExactMatch (groups: CoinGroup[], target: number, costOfChange: number, feeRate: number): CoinGroup[] | null {
  const items = groups
    .map((g) => ({ g, eff: effectiveValue(g, feeRate) }))
    .filter((x) => x.eff > 0)
    .sort((a, b) => b.eff - a.eff);
  const rest: number[] = new Array(items.length + 1).fill(0);
  for (let i = items.length - 1; i >= 0; i--) rest[i] = rest[i + 1] + items[i].eff;

  let best: number[] | null = null;
  let bestExcess = Infinity;
  let tries = 0;
  const picked: number[] = [];
  const walk = (i: number, sum: number): void => {
    tries += 1;
    if (tries > EXACT_MATCH_MAX_TRIES || sum > target + costOfChange) return;
    if (sum >= target) {
      if (sum - target < bestExcess) {
        bestExcess = sum - target;
        best = picked.slice();
      }
      return;
    }
    if (i >= items.length || sum + rest[i] < target) return;
    picked.push(i);
    walk(i + 1, sum + items[i].eff);
    picked.pop();
    // Leaving out a group worth the same as one just left out finds nothing new.
    let next = i + 1;
    while (next < items.length && items[next].eff === items[i].eff) next += 1;
    walk(next, sum);
  };
  walk(0, 0);
  const found = best as number[] | null;
  return found ? found.map((i) => items[i].g) : null;
}

interface Selection {
  coins: WalletUtxo[];
  noChange: boolean;
  strategy: 'exact' | 'largest-first';
}

/** Pick coins from one tier of groups, or null when they cannot pay. */
function selectFrom (groups: CoinGroup[], amount: number, feeRate: number, recipient: Buffer, changeScript: Buffer): Selection | null {
  const changeOutputFee = (8 + 1 + changeScript.length) * feeRate;
  const costOfChange = changeOutputFee + P2WPKH_INPUT_VBYTES * feeRate;
  const target = amount + (estimateVsize(0, [recipient]) * feeRate);

  const exact = selectExactMatch(groups, target, costOfChange, feeRate);
  if (exact) {
    const coins = exact.flatMap((g) => g.coins);
    const inputSats = coins.reduce((n, u) => n + u.amountSats, 0);
    // Effective values round fees down; check with the fee that will be paid.
    if (inputSats >= amount + feeFor(coins.length, [recipient], feeRate)) return { coins, noChange: true, strategy: 'exact' };
  }

  const ordered = groups.slice().sort((a, b) => effectiveValue(b, feeRate) - effectiveValue(a, feeRate));
  const coins: WalletUtxo[] = [];
  let inputSats = 0;
  let fundedWithoutChange: { coins: WalletUtxo[]; excess: number } | null = null;
  for (const g of ordered) {
    coins.push(...g.coins);
    inputSats += g.valueSats;
    const change = inputSats - amount - feeFor(coins.length, [recipient, changeScript], feeRate);
    if (change >= DUST_SATS) {
      // A smaller set already paid without change, for no more than change would cost: keep it.
      if (fundedWithoutChange && fundedWithoutChange.excess <= costOfChange) {
        return { coins: fundedWithoutChange.coins, noChange: true, strategy: 'largest-first' };
      }
      return { coins: coins.slice(), noChange: false, strategy: 'largest-first' };
    }
    const excess = inputSats - amount - feeFor(coins.length, [recipient], feeRate);
    if (excess >= 0 && !fundedWithoutChange) fundedWithoutChange = { coins: coins.slice(), excess };
  }
  return fundedWithoutChange ? { coins: fundedWithoutChange.coins, noChange: true, strategy: 'largest-first' } : null;
}

function plural (n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Pick coins and work out change and fee.
 *
 * Automatic selection leaves out coins held by a payment still pending
 * (`reserved`) and coins worth less than the fee to spend them, spends every
 * coin at an address together, prefers confirmed coins, and looks for a set
 * that pays with no change before falling back to largest first.
 * @param opts.selected Coin ids (`txid:vout`) the user chose; none = automatic.
 * @param opts.sendMax Send everything in the chosen coins (all spendable coins when none chosen), no change.
 * @param opts.reserved Coin ids already spent by a payment Passport sent that has not confirmed.
 * @param opts.ownAddresses This account's addresses, to warn about paying itself.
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
  reserved?: string[];
  ownAddresses?: string[];
}): PlanResult {
  const { network } = opts;
  const address = String(opts.address || '').trim();
  const recipient = addressScript(address, network);
  if (!recipient) return { ok: false, error: 'Enter a valid address for this network.' };
  const feeRate = Number(opts.feeRate);
  if (!Number.isFinite(feeRate) || feeRate < 1) return { ok: false, error: 'The fee rate must be at least 1 sat/vB.' };
  if (feeRate > MAX_FEE_RATE) return { ok: false, error: `The fee rate is above ${MAX_FEE_RATE} sat/vB.` };
  const changeScript = addressScript(opts.changeAddress, network);
  if (!changeScript) return { ok: false, error: 'Could not derive a change address.' };
  if (changeScript.equals(recipient)) return { ok: false, error: 'The change address is the address you are paying; Passport will not reuse it.' };

  const reserved = new Set((opts.reserved || []).map((s) => String(s).toLowerCase()));
  const chosen = new Set((opts.selected || []).map((s) => String(s).toLowerCase()));
  const coinControl = chosen.size > 0;
  const spendable = opts.utxos.filter((u) => u.spendable);
  const warnings: string[] = [];

  const own = new Set((opts.ownAddresses || []).map((a) => String(a).toLowerCase()));
  if (own.has(address.toLowerCase())) warnings.push('This pays an address of this same account.');

  let pool: WalletUtxo[];
  if (coinControl) {
    pool = spendable.filter((u) => chosen.has(utxoId(u)));
    if (pool.length !== chosen.size) return { ok: false, error: 'Some chosen coins cannot be spent here.' };
    const held = pool.filter((u) => reserved.has(utxoId(u))).length;
    if (held) return { ok: false, error: `${plural(held, 'chosen coin is', 'chosen coins are')} already spent by a payment you sent that has not confirmed.` };
    const scripts = new Set(pool.map((u) => u.scriptPubKey));
    const leftBehind = spendable.filter((u) => scripts.has(u.scriptPubKey) && !chosen.has(utxoId(u)) && !reserved.has(utxoId(u))).length;
    if (leftBehind) {
      warnings.push(`${plural(leftBehind, 'other coin stays', 'other coins stay')} at an address you are spending from; spending ${leftBehind === 1 ? 'it' : 'them'} later links the two payments.`);
    }
  } else {
    const free = spendable.filter((u) => !reserved.has(utxoId(u)));
    const held = spendable.length - free.length;
    pool = free.filter((u) => isEconomical(u, feeRate));
    const small = free.length - pool.length;
    if (held) warnings.push(`${plural(held, 'coin is', 'coins are')} held for a payment you sent that has not confirmed.`);
    if (small) warnings.push(`${plural(small, 'coin is', 'coins are')} worth less than the fee to spend ${small === 1 ? 'it' : 'them'} at this rate and ${small === 1 ? 'was' : 'were'} left out.`);
    if (!pool.length) {
      if (spendable.length && !free.length) return { ok: false, error: 'Every coin is held for a payment you sent that has not confirmed yet.' };
      if (free.length) return { ok: false, error: 'Every coin is worth less than the fee to spend it at this rate.' };
    }
  }
  if (!pool.length) return { ok: false, error: 'There are no coins to spend.' };

  const sendMax = !!opts.sendMax;
  if (sendMax) {
    const inputSats = pool.reduce((n, u) => n + u.amountSats, 0);
    const vsize = estimateVsize(pool.length, [recipient]);
    const feeSats = Math.ceil(vsize * feeRate);
    const sendSats = inputSats - feeSats;
    if (sendSats < DUST_SATS) return { ok: false, error: 'After the fee there is nothing left to send.' };
    return {
      ok: true,
      plan: finish({
        network, inputs: pool, outputs: [{ address, amountSats: sendSats, role: 'recipient' }], inputSats, sendSats, changeSats: 0, feeSats, feeRate, vsize, dustToFee: 0, sendMax, coinControl, strategy: 'max', warnings
      })
    };
  }

  const amount = Number(opts.amountSats);
  if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, error: 'Enter an amount.' };
  if (amount > MAX_SATS) return { ok: false, error: 'That is more than 21 million bitcoin.' };
  if (amount < DUST_SATS) return { ok: false, error: `The amount is below the ${DUST_SATS}-sat dust limit.` };

  let inputs: WalletUtxo[];
  let noChange = false;
  let strategy: PaymentPlan['strategy'] = 'manual';
  if (coinControl) {
    inputs = pool;
  } else {
    const groups = groupByScript(pool);
    const confirmed = groups.filter((g) => g.confirmed);
    const tiers = confirmed.length && confirmed.length < groups.length ? [confirmed, groups] : [groups];
    let picked: Selection | null = null;
    for (const tier of tiers) {
      picked = selectFrom(tier, amount, feeRate, recipient, changeScript);
      if (picked) break;
    }
    if (!picked) {
      const have = pool.reduce((n, u) => n + u.amountSats, 0);
      const need = amount + feeFor(pool.length, [recipient], feeRate);
      return { ok: false, error: `Not enough funds: ${have.toLocaleString('en-US')} sats available, ${need.toLocaleString('en-US')} needed with the fee.` };
    }
    inputs = picked.coins;
    noChange = picked.noChange;
    strategy = picked.strategy;
  }

  const changeHex = changeScript.toString('hex');
  if (inputs.some((u) => u.scriptPubKey === changeHex)) return { ok: false, error: 'The change address already holds coins; Passport will not reuse it.' };

  const inputSats = inputs.reduce((n, u) => n + u.amountSats, 0);
  const withChange = feeFor(inputs.length, [recipient, changeScript], feeRate);
  const noChangeFee = feeFor(inputs.length, [recipient], feeRate);
  if (inputSats < amount + noChangeFee) {
    return { ok: false, error: `Not enough funds: ${inputSats.toLocaleString('en-US')} sats in the chosen coins, ${(amount + noChangeFee).toLocaleString('en-US')} needed with the fee.` };
  }
  const change = inputSats - amount - withChange;
  if (!noChange && change >= DUST_SATS) {
    return {
      ok: true,
      plan: finish({
        network,
        inputs,
        outputs: [
          { address, amountSats: amount, role: 'recipient' },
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
        strategy,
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
      outputs: [{ address, amountSats: amount, role: 'recipient' }],
      inputSats,
      sendSats: amount,
      changeSats: 0,
      feeSats: fee,
      feeRate,
      vsize: estimateVsize(inputs.length, [recipient]),
      dustToFee: fee - noChangeFee,
      sendMax,
      coinControl,
      strategy,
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
  if (unconfirmed) plan.warnings.push(`${plural(unconfirmed, 'coin is', 'coins are')} not confirmed yet.`);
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
  return {
    hex: tx.toHex(), txid: tx.getId(), vsize, feeSats, feeRate: Math.round((feeSats / vsize) * 100) / 100
  };
}
