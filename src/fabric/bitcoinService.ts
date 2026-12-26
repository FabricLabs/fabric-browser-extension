'use strict';

/**
 * Bitcoin wallet service for Fabric Passport.
 *
 * Uses a Fabric node's `/services/bitcoin` HTTP API as a block-explorer and wallet backend.
 * Private keys never leave the extension. Balance lookups send the account xpub and its first
 * watch addresses to the node in a POST body (`POST …/services/bitcoin/xpub`), never in the URL;
 * the node can link every address of that account.
 *
 * Compatible with any Fabric node that exposes the standard Bitcoin service surface
 * (hub.fabric.pub, local `node scripts/hub.js`, or any `@fabric/http` instance with Bitcoin enabled).
 */

import { BIP32Factory, BIP32Interface } from 'bip32';
import * as ecc from 'tiny-secp256k1';
import * as bitcoin from 'bitcoinjs-lib';
import { swallowNonFatal } from '../utils/nonFatal';

bitcoin.initEccLib(ecc);
const bip32 = BIP32Factory(ecc);

const DEFAULT_FETCH_TIMEOUT_MS = 15_000;

/** A node's answer, its JSON body read under the same deadline as the request. */
export interface FetchedJson {
  ok: boolean;
  status: number;
  /** Parsed body, or undefined when it was not JSON. */
  body: any;
}

/**
 * Fetch and read the JSON body before one deadline: a node that sends headers
 * and then stalls mid-body is cut off too. A non-2xx answer still has its body
 * read (best effort) so callers can show the node's message. Redirects are
 * refused: these requests carry the wallet's xpubs, meant for this node only.
 */
export async function fetchJson (url: string, init: RequestInit, timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS): Promise<FetchedJson> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, redirect: 'error', signal: controller.signal });
    let body: any;
    try {
      body = await res.json();
    } catch (err: unknown) {
      if (res.ok) throw err;
      body = undefined;
    }
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A JSON-RPC error the node itself answered with (as opposed to no answer).
 * Marked with a property, not a subclass: `instanceof` on Error subclasses
 * breaks when the bundle is compiled to ES5.
 */
function nodeAnsweredError (message: string): Error {
  return Object.assign(new Error(message), { nodeAnswered: true });
}

function isNodeAnswer (err: unknown): boolean {
  return !!(err && typeof err === 'object' && (err as { nodeAnswered?: boolean }).nodeAnswered === true);
}

export interface FabricBitcoinNodeConfig {
  baseUrl: string;
}

/** Optional auth for Hub watch-only xpub routes when `FABRIC_BITCOIN_XPUB_QUERY_TOKEN` is set. */
export interface FabricBitcoinHttpOpts {
  xpubQueryToken?: string | null;
  /** Standard (`m/44'`) account xpub watched beside the SegWit (`m/84'`) one. */
  standardXpub?: string | null;
}

/** Watch addresses of an account wallet: SegWit receive, plus standard receive when given. */
function watchAddresses (xpub: string, networkName: string, count: number, standardXpub?: string | null): string[] {
  const out = deriveReceiveAddresses(xpub, networkName, count);
  const standard = String(standardXpub ?? '').trim();
  if (standard) out.push(...deriveReceiveAddresses(standard, networkName, count, 'pkh'));
  return out;
}

function trimXpubQueryToken (t?: string | null): string | undefined {
  const s = String(t ?? '').trim();
  return s || undefined;
}

function xpubQueryAuthHeaders (xpubQueryToken?: string | null): Record<string, string> {
  const tok = trimXpubQueryToken(xpubQueryToken);
  if (!tok) return {};
  return { 'X-Fabric-Xpub-Query-Token': tok };
}

export interface WalletBalance {
  balanceSats: number;
  confirmedSats: number;
  unconfirmedSats: number;
  network: string | null;
  height: number | null;
  updatedAt: number;
}

export interface WalletTransaction {
  txid: string;
  amount: number;
  confirmations: number;
  time: number;
  category: string;
  address?: string;
  fee?: number;
  label?: string;
}

export interface BitcoinStatus {
  available: boolean;
  network: string | null;
  height: number | null;
  bestBlockHash: string | null;
  mempoolTxCount: number | null;
}

function networkFromName (name: string): bitcoin.networks.Network {
  const n = String(name || 'regtest').toLowerCase();
  if (n === 'mainnet' || n === 'main') return bitcoin.networks.bitcoin;
  if (n.startsWith('testnet') || n === 'signet' || n === 'test') return bitcoin.networks.testnet;
  return bitcoin.networks.regtest;
}

/**
 * Decode an extended public key regardless of whether the chain is regtest/testnet/mainnet.
 * Fabric / Hub identities typically store a mainnet-prefixed `xpub` (BIP32 version bytes) while
 * the node runs regtest — `bip32.fromBase58(xpub, regtest)` rejects that mismatch.
 */
function decodeBip32Root (xpub: string): BIP32Interface | null {
  const trimmed = String(xpub || '').trim();
  if (!trimmed) return null;
  for (const net of [bitcoin.networks.bitcoin, bitcoin.networks.testnet, bitcoin.networks.regtest]) {
    try {
      return bip32.fromBase58(trimmed, net);
    } catch (_e) {
      /* try next network's version bytes */
    }
  }
  return null;
}

/**
 * Derive receive addresses (external chain `…/0/i`) from an account xpub for
 * watch-only balance: native SegWit for `m/84'`, legacy (`pkh`) for `m/44'`.
 */
export function deriveReceiveAddresses (xpub: string, networkName: string, count = 20, script: 'wpkh' | 'pkh' = 'wpkh'): string[] {
  const addressNetwork = networkFromName(networkName);
  const root = decodeBip32Root(xpub);
  if (!root) return [];
  const pay = script === 'pkh' ? bitcoin.payments.p2pkh : bitcoin.payments.p2wpkh;
  try {
    const addrs: string[] = [];
    for (let i = 0; i < count; i++) {
      const child = root.derive(0).derive(i);
      const { address } = pay({ pubkey: Buffer.from(child.publicKey), network: addressNetwork });
      if (address) addrs.push(address);
    }
    return addrs;
  } catch (err: unknown) {
    swallowNonFatal('bitcoin-derive-receive-addrs', err);
    return [];
  }
}

/**
 * Derive a single receive address at a specific index.
 * Falls back to the xpub's own key when it's a leaf (no child derivation possible).
 */
export function deriveReceiveAddress (xpub: string, networkName: string, index = 0): string | null {
  if (!Number.isInteger(index) || index < 0) return null;
  const addressNetwork = networkFromName(networkName);
  const root = decodeBip32Root(xpub);
  if (!root) return null;
  try {
    try {
      const child = root.derive(0).derive(index);
      const { address } = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(child.publicKey), network: addressNetwork });
      if (address) return address;
    } catch (err: unknown) {
      swallowNonFatal('bitcoin-derive-receive-index', err);
    }
    const { address } = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(root.publicKey), network: addressNetwork });
    return address ?? null;
  } catch (err: unknown) {
    swallowNonFatal('bitcoin-derive-receive-address', err);
    return null;
  }
}

/**
 * Native SegWit address at `chain` (0 receive, 1 change) / `index` of an account xpub.
 * @returns null when the xpub or index is not usable.
 */
export function deriveWalletAddress (xpub: string, networkName: string, chain: 0 | 1 | number, index: number): string | null {
  if ((chain !== 0 && chain !== 1) || !Number.isInteger(index) || index < 0 || index > 0x7fffffff) return null;
  const root = decodeBip32Root(xpub);
  if (!root) return null;
  try {
    const child = root.derive(chain).derive(index);
    const { address } = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(child.publicKey), network: networkFromName(networkName) });
    return address ?? null;
  } catch (err: unknown) {
    swallowNonFatal('bitcoin-derive-wallet-address', err);
    return null;
  }
}

async function fabricJsonRpcPost (
  baseUrl: string,
  pathSuffix: string,
  method: string,
  params: unknown[] = []
): Promise<unknown> {
  const url = `${baseUrl.replace(/\/+$/, '')}${pathSuffix}`;
  const res = await fetchJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: Date.now(), method, params
    })
  });
  const body = res.body;
  if (body && typeof body === 'object' && body.error) throw nodeAnsweredError(String(body.error.message || 'RPC error'));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!body || typeof body !== 'object') throw new Error('The Fabric node answered with no JSON.');
  return body.result;
}

async function rpc (baseUrl: string, method: string, params: unknown[] = []): Promise<unknown> {
  return fabricJsonRpcPost(baseUrl, '/services/rpc', method, params);
}

async function bitcoinRpc (baseUrl: string, method: string, params: unknown[] = []): Promise<unknown> {
  return fabricJsonRpcPost(baseUrl, '/services/bitcoin', method, params);
}

export async function fetchBitcoinStatus (baseUrl: string): Promise<BitcoinStatus> {
  try {
    const r = await rpc(baseUrl, 'GetBitcoinStatus') as Record<string, unknown>;
    return {
      available: !!r?.available,
      network: typeof r?.network === 'string' ? r.network : null,
      height: typeof r?.height === 'number' ? r.height : null,
      bestBlockHash: [r?.bestHash, r?.bestBlockHash].find((value): value is string => typeof value === 'string') ?? null,
      mempoolTxCount: typeof r?.mempoolTxCount === 'number' ? r.mempoolTxCount : null
    };
  } catch (err: unknown) {
    swallowNonFatal('bitcoin-fetch-status', err);
    return {
      available: false, network: null, height: null, bestBlockHash: null, mempoolTxCount: null
    };
  }
}

/** The wallet goes in a POST body, never the URL, so it stays out of proxy and server logs. */
function xpubQueryBody (xpub: string, addresses: string[], standardXpub?: string | null): Record<string, unknown> {
  const body: Record<string, unknown> = { xpub };
  if (standardXpub) body.standardXpub = String(standardXpub).trim();
  if (addresses.length > 0) body.addresses = addresses;
  return body;
}

export async function fetchWalletBalance (
  baseUrl: string,
  xpub: string,
  networkName: string,
  opts?: FabricBitcoinHttpOpts
): Promise<WalletBalance> {
  const addresses = watchAddresses(xpub, networkName, 20, opts?.standardXpub);

  try {
    const status = await fetchBitcoinStatus(baseUrl);
    if (!status.available) {
      return {
        balanceSats: 0, confirmedSats: 0, unconfirmedSats: 0, network: null, height: null, updatedAt: Date.now()
      };
    }

    const root = baseUrl.replace(/\/+$/, '');
    const res = await fetchJson(`${root}/services/bitcoin/xpub`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...xpubQueryAuthHeaders(opts?.xpubQueryToken) },
      body: JSON.stringify(xpubQueryBody(xpub, addresses, opts?.standardXpub))
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = res.body;

    const bal = data?.balanceSats ?? data?.balance_sats ?? 0;
    const conf = data?.confirmedSats ?? data?.confirmed_sats ?? bal;
    const unconf = data?.unconfirmedSats ?? data?.unconfirmed_sats ?? 0;
    const toSats = (v: unknown, fallback = 0): number => {
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    };

    return {
      balanceSats: toSats(bal),
      confirmedSats: toSats(conf, toSats(bal)),
      unconfirmedSats: toSats(unconf),
      network: status.network,
      height: status.height,
      updatedAt: Date.now()
    };
  } catch (err: unknown) {
    swallowNonFatal('bitcoin-fetch-wallet-balance', err);
    return {
      balanceSats: 0, confirmedSats: 0, unconfirmedSats: 0, network: networkName, height: null, updatedAt: Date.now()
    };
  }
}

export async function fetchTransactionHistory (
  baseUrl: string,
  xpub: string,
  networkName: string,
  count = 25,
  opts?: FabricBitcoinHttpOpts
): Promise<WalletTransaction[]> {
  const trimmedXpub = String(xpub || '').trim();
  if (!trimmedXpub) return [];

  const root = baseUrl.replace(/\/+$/, '');
  const limit = Math.max(1, Math.min(100, count));
  const watchAddrs = watchAddresses(trimmedXpub, networkName, 50, opts?.standardXpub);

  try {
    const res = await fetchJson(`${root}/services/bitcoin/xpub/transactions`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...xpubQueryAuthHeaders(opts?.xpubQueryToken) },
      body: JSON.stringify({ ...xpubQueryBody(trimmedXpub, watchAddrs, opts?.standardXpub), limit })
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (res.body || {}) as Record<string, unknown>;
    const raw = data.transactions;
    if (!Array.isArray(raw)) return [];

    return raw.map((tx: Record<string, unknown>) => {
      const ourAmt = tx.ourAmount != null ? Number(tx.ourAmount) : NaN;
      const legacyAmt = tx.amount != null ? Number(tx.amount) : 0;
      const amountBtc = Number.isFinite(ourAmt) ? ourAmt : legacyAmt;
      return {
        txid: String(tx.txid || ''),
        amount: amountBtc,
        confirmations: Number(tx.confirmations || 0),
        time: Number(tx.time || tx.blocktime || tx.timereceived || 0),
        category: String(tx.category || 'receive'),
        address: typeof tx.address === 'string' ? tx.address : undefined,
        fee: typeof tx.fee === 'number' ? tx.fee : undefined,
        label: typeof tx.label === 'string' ? tx.label : undefined
      };
    });
  } catch (err: unknown) {
    swallowNonFatal('bitcoin-fetch-tx-history', err);
    return [];
  }
}

/**
 * The account's unspent outputs as the node's xpub scan (`scantxoutset`) finds
 * them: confirmed coins only. Rows are the node's; read them with
 * `readWalletUtxos` (`bitcoinPayment.ts`). Throws when the node cannot scan.
 */
export async function fetchWalletUtxos (
  baseUrl: string,
  xpub: string,
  networkName: string,
  opts?: FabricBitcoinHttpOpts
): Promise<unknown[]> {
  const trimmed = String(xpub || '').trim();
  if (!trimmed) return [];
  const root = baseUrl.replace(/\/+$/, '');
  const res = await fetchJson(`${root}/services/bitcoin/xpub/utxos`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...xpubQueryAuthHeaders(opts?.xpubQueryToken) },
    body: JSON.stringify(xpubQueryBody(trimmed, watchAddresses(trimmed, networkName, 20, opts?.standardXpub), opts?.standardXpub))
  });
  if (!res.ok) throw new Error(`The Fabric node could not list coins (HTTP ${res.status}).`);
  const data = (res.body || {}) as Record<string, unknown>;
  return Array.isArray(data.utxos) ? data.utxos : [];
}

/**
 * Fee rate (sat/vB) for confirmation within `blocks`, from the node's
 * `estimatesmartfee`, or null when it has no estimate (regtest, a new node).
 */
export async function fetchFeeRate (baseUrl: string, blocks = 6): Promise<number | null> {
  try {
    const r = await bitcoinRpc(baseUrl, 'estimatesmartfee', [blocks]) as { feerate?: number } | null;
    const btcPerKvb = Number(r && r.feerate);
    if (!Number.isFinite(btcPerKvb) || btcPerKvb <= 0) return null;
    return Math.max(1, Math.ceil((btcPerKvb * 1e8) / 1000));
  } catch (err: unknown) {
    swallowNonFatal('bitcoin-estimate-fee', err);
    return null;
  }
}

export async function fetchReceiveAddressFromNode (baseUrl: string): Promise<string | null> {
  try {
    const addr = await bitcoinRpc(baseUrl, 'getnewaddress', ['', 'bech32']) as string;
    return typeof addr === 'string' ? addr : null;
  } catch (err: unknown) {
    swallowNonFatal('bitcoin-getnewaddress', err);
    return null;
  }
}

/** Whether the node's mempool would take a signed transaction (`testmempoolaccept`, public). */
export async function testTransaction (baseUrl: string, txHex: string): Promise<{ allowed: boolean; reason: string | null; vsize: number | null; feeSats: number | null }> {
  const r = await bitcoinRpc(baseUrl, 'testmempoolaccept', [[txHex]]) as Array<Record<string, any>>;
  const row = Array.isArray(r) ? r[0] : null;
  if (!row) throw new Error('The Fabric node gave no answer.');
  const fee = row.fees && row.fees.base != null ? Math.round(Number(row.fees.base) * 1e8) : null;
  return {
    allowed: row.allowed === true,
    reason: row.allowed === true ? null : String(row['reject-reason'] || row['package-error'] || 'rejected'),
    vsize: Number.isFinite(Number(row.vsize)) ? Number(row.vsize) : null,
    feeSats: Number.isFinite(fee as number) ? fee : null
  };
}

/**
 * How a relay attempt ended. `rejected` means the node answered and refused
 * it, so it was not sent from there. `unknown` means no clear answer came back
 * (timeout, dropped connection, HTTP error): the node may have sent it anyway.
 */
export type RelayResult =
  | { ok: true; txid: string }
  | { ok: false; outcome: 'rejected'; error: string }
  | { ok: false; outcome: 'unknown'; error: string };

/**
 * Relay a signed transaction through the node's `BroadcastSignedTransaction`
 * (no admin token on regtest, or when the operator allows public broadcast).
 */
export async function relaySignedTransaction (baseUrl: string, txHex: string): Promise<RelayResult> {
  try {
    const r = await rpc(baseUrl, 'BroadcastSignedTransaction', [{ signedTxHex: txHex }]) as Record<string, unknown>;
    if (r && r.status === 'success' && typeof r.txid === 'string') return { ok: true, txid: r.txid };
    if (r && typeof r === 'object' && r.status != null) {
      return { ok: false, outcome: 'rejected', error: String(r.message || 'The Fabric node did not broadcast it.') };
    }
    return { ok: false, outcome: 'unknown', error: 'The Fabric node gave no clear answer.' };
  } catch (err: unknown) {
    const error = err instanceof Error ? err.message : String(err);
    return { ok: false, outcome: isNodeAnswer(err) ? 'rejected' : 'unknown', error };
  }
}

export async function broadcastTransaction (baseUrl: string, txHex: string): Promise<string> {
  const txid = await bitcoinRpc(baseUrl, 'sendrawtransaction', [txHex]) as string;
  return String(txid);
}

export function formatSats (sats: number): string {
  const n = Number(sats);
  if (!Number.isFinite(n)) return '0';
  if (Math.abs(n) >= 100_000_000) {
    return `${(n / 1e8).toFixed(8)} BTC`;
  }
  return `${Math.round(n).toLocaleString('en-US')} sats`;
}

export function formatBtc (sats: number): string {
  const n = Number(sats);
  if (!Number.isFinite(n)) return '0.00000000';
  return (n / 1e8).toFixed(8);
}
