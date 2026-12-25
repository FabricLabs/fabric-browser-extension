'use strict';

/**
 * Light client (SPV) checks over public Esplora servers.
 *
 * An Esplora server (mempool.space, blockstream.info, or one of your own)
 * answers over HTTPS, which an extension can reach; raw Bitcoin P2P can't be
 * opened from a browser. Passport doesn't take its word on anything it can
 * check:
 *
 * - **Headers:** each 80-byte header's double-SHA256 must meet the target its
 *   `bits` name, and that target must be at least as hard as a floor for the
 *   network, so a server can't hand over headers made with trivial work.
 * - **Inclusion:** a transaction is in a block only when its Merkle branch,
 *   hashed up from the txid, gives that block header's Merkle root.
 * - **Tip:** servers run by different people are asked for their tip; Passport
 *   reports whether they agree, and checks each tip header's work.
 *
 * This is SPV, not full validation: it proves work was spent on a header and
 * that a transaction is committed to by it, not that the block's other
 * transactions are valid.
 *
 * Pure apart from the `fetch` helpers at the bottom.
 */

import { Buffer } from 'buffer';
import { crypto as bcrypto } from 'bitcoinjs-lib';

export type LightClientNetwork = 'mainnet' | 'testnet' | 'testnet4' | 'signet';

export const LIGHT_CLIENT_NETWORKS: readonly LightClientNetwork[] = ['mainnet', 'testnet', 'testnet4', 'signet'];

/** A public (or your own) Esplora server. */
export interface LightClientNode {
  id: string;
  /** Esplora API base, e.g. `https://mempool.space/api`. */
  url: string;
  network: LightClientNetwork;
  /** Operator, for telling servers apart (agreement needs different operators). */
  operator: string;
  isActive: boolean;
}

/**
 * Public Esplora servers by two operators. Mainnet and testnet (testnet3)
 * have both, so their tips can be compared; testnet4 and signet have one.
 */
export const DEFAULT_LIGHT_CLIENT_NODES: LightClientNode[] = [
  {
    id: 'mempool-mainnet', url: 'https://mempool.space/api', network: 'mainnet', operator: 'mempool.space', isActive: true
  },
  {
    id: 'blockstream-mainnet', url: 'https://blockstream.info/api', network: 'mainnet', operator: 'blockstream.info', isActive: true
  },
  {
    id: 'mempool-testnet', url: 'https://mempool.space/testnet/api', network: 'testnet', operator: 'mempool.space', isActive: true
  },
  {
    id: 'blockstream-testnet', url: 'https://blockstream.info/testnet/api', network: 'testnet', operator: 'blockstream.info', isActive: true
  },
  {
    id: 'mempool-testnet4', url: 'https://mempool.space/testnet4/api', network: 'testnet4', operator: 'mempool.space', isActive: true
  },
  {
    id: 'mempool-signet', url: 'https://mempool.space/signet/api', network: 'signet', operator: 'mempool.space', isActive: true
  }
];

/** Easiest target Bitcoin allows on mainnet / testnets (difficulty 1). */
const POW_LIMIT = BigInt('0x00000000ffff0000000000000000000000000000000000000000000000000000');
/** Signet's proof-of-work limit. */
const SIGNET_POW_LIMIT = BigInt('0x00000377ae000000000000000000000000000000000000000000000000000000');

/**
 * Easiest target Passport accepts per network. Mainnet: difficulty 10^12
 * (far below today's, far above what one machine can fake). Test networks
 * allow minimum-difficulty blocks, so only their limit applies.
 */
export const TARGET_FLOOR: Record<LightClientNetwork, bigint> = {
  mainnet: POW_LIMIT / BigInt(1e12),
  testnet: POW_LIMIT,
  testnet4: POW_LIMIT,
  signet: SIGNET_POW_LIMIT
};

/** Target encoded by compact `bits`. */
export function targetFromBits (bits: number): bigint {
  const exponent = bits >>> 24;
  const mantissa = BigInt(bits & 0x007fffff);
  if (bits & 0x00800000) return BigInt(0); // negative: no valid target
  return exponent <= 3
    ? mantissa >> BigInt(8 * (3 - exponent))
    : mantissa << BigInt(8 * (exponent - 3));
}

export interface BlockHeader {
  /** Block hash, display order (big-endian hex). */
  hash: string;
  version: number;
  /** Previous block hash, display order. */
  previous: string;
  /** Merkle root, display order. */
  merkleRoot: string;
  time: number;
  bits: number;
  nonce: number;
}

function displayHex (le: Uint8Array): string {
  return Buffer.from(le).reverse().toString('hex');
}

function hash256 (data: Uint8Array): Buffer {
  return Buffer.from(bcrypto.hash256(Buffer.from(data)));
}

/** Parse an 80-byte header (hex). Throws when it isn't one. */
export function parseHeader (hex: string): BlockHeader {
  const raw = Buffer.from(String(hex || '').trim(), 'hex');
  if (raw.length !== 80) throw new Error('block header must be 80 bytes');
  return {
    hash: displayHex(hash256(raw)),
    version: raw.readInt32LE(0),
    previous: displayHex(raw.subarray(4, 36)),
    merkleRoot: displayHex(raw.subarray(36, 68)),
    time: raw.readUInt32LE(68),
    bits: raw.readUInt32LE(72),
    nonce: raw.readUInt32LE(76)
  };
}

export type HeaderCheck = { ok: true; header: BlockHeader } | { ok: false; error: string };

/** A header's work: its hash meets its target, and the target is within the network's floor. */
export function checkHeaderWork (hex: string, network: LightClientNetwork, expectHash?: string): HeaderCheck {
  let header: BlockHeader;
  try {
    header = parseHeader(hex);
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : 'bad header' };
  }
  if (expectHash && header.hash !== String(expectHash).toLowerCase()) return { ok: false, error: 'header does not hash to the block it was asked for' };
  const target = targetFromBits(header.bits);
  if (target <= BigInt(0)) return { ok: false, error: 'header has no valid target' };
  if (target > TARGET_FLOOR[network]) return { ok: false, error: `header's difficulty is below the ${network} floor` };
  if (BigInt(`0x${header.hash}`) > target) return { ok: false, error: 'header hash does not meet its target' };
  return { ok: true, header };
}

/** Headers (hex, oldest first) that each meet their work and link by hash. */
export function checkHeaderChain (headers: string[], network: LightClientNetwork): HeaderCheck & { tip?: BlockHeader } {
  let previous: BlockHeader | null = null;
  for (const hex of headers) {
    const checked = checkHeaderWork(hex, network);
    if (!checked.ok) return checked;
    if (previous && checked.header.previous !== previous.hash) return { ok: false, error: 'headers do not link' };
    previous = checked.header;
  }
  if (!previous) return { ok: false, error: 'no headers' };
  return { ok: true, header: previous, tip: previous };
}

/**
 * Whether `txid` is committed to by `merkleRoot` (both display order) through
 * the Esplora Merkle branch (`merkle`, display-order hashes) at `pos`.
 */
export function checkMerkleProof (txid: string, proof: { merkle: string[]; pos: number }, merkleRoot: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(txid) || !/^[0-9a-f]{64}$/i.test(merkleRoot)) return false;
  if (!proof || !Array.isArray(proof.merkle) || !Number.isInteger(proof.pos) || proof.pos < 0) return false;
  let hash: Buffer = Buffer.from(txid, 'hex').reverse();
  let pos = proof.pos;
  for (const sibling of proof.merkle) {
    if (!/^[0-9a-f]{64}$/i.test(sibling)) return false;
    const other = Buffer.from(sibling, 'hex').reverse();
    hash = hash256(pos & 1 ? Buffer.concat([other, hash]) : Buffer.concat([hash, other]));
    pos >>>= 1;
  }
  if (pos !== 0) return false;
  return displayHex(hash) === merkleRoot.toLowerCase();
}

/** A light client node as it comes out of storage, or null. */
export function readLightClientNode (value: unknown): LightClientNode | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const network = LIGHT_CLIENT_NETWORKS.find((n) => n === v.network);
  if (!network || typeof v.id !== 'string' || typeof v.url !== 'string') return null;
  let url: URL;
  try {
    url = new URL(v.url);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname)) return null;
  return {
    id: v.id,
    url: v.url.replace(/\/+$/, ''),
    network,
    operator: typeof v.operator === 'string' && v.operator ? v.operator : url.host,
    isActive: v.isActive !== false
  };
}

/** Stored light client nodes, or the defaults when none were ever saved. */
export function normalizeLightClientNodes (value: unknown): LightClientNode[] {
  if (!Array.isArray(value)) return DEFAULT_LIGHT_CLIENT_NODES.map((n) => ({ ...n }));
  return value.map(readLightClientNode).filter((n): n is LightClientNode => !!n);
}

export type FetchLike = (url: string, init?: { signal?: AbortSignal; redirect?: 'error' }) => Promise<{ ok: boolean; status: number; text: () => Promise<string>; json: () => Promise<any> }>;

async function getText (fetchImpl: FetchLike, url: string): Promise<string> {
  const response = await fetchImpl(url, { redirect: 'error' });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return (await response.text()).trim();
}

export interface TipReport {
  node: LightClientNode;
  ok: boolean;
  height: number | null;
  hash: string | null;
  error: string | null;
}

/** Ask one server for its tip and check the tip header's work. */
export async function checkNodeTip (node: LightClientNode, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<TipReport> {
  try {
    const hash = (await getText(fetchImpl, `${node.url}/blocks/tip/hash`)).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('tip hash is not a block hash');
    const height = Number(await getText(fetchImpl, `${node.url}/blocks/tip/height`));
    const header = await getText(fetchImpl, `${node.url}/block/${hash}/header`);
    const checked = checkHeaderWork(header, node.network, hash);
    if (!checked.ok) throw new Error(checked.error);
    return {
      node, ok: true, height: Number.isFinite(height) ? height : null, hash, error: null
    };
  } catch (e: unknown) {
    return {
      node, ok: false, height: null, hash: null, error: e instanceof Error ? e.message : String(e)
    };
  }
}

export interface AgreementReport {
  network: LightClientNetwork;
  reports: TipReport[];
  /** Distinct operators whose tip checked out. */
  operators: number;
  /** Their tips are within `slack` blocks of each other. */
  agree: boolean;
}

/** Ask every active server of `network` and compare their checked tips. */
export async function checkAgreement (nodes: LightClientNode[], network: LightClientNetwork, fetchImpl: FetchLike = fetch as unknown as FetchLike, slack = 2): Promise<AgreementReport> {
  const active = nodes.filter((n) => n.isActive && n.network === network);
  const reports = await Promise.all(active.map((n) => checkNodeTip(n, fetchImpl)));
  const good = reports.filter((r) => r.ok && r.height != null);
  const heights = good.map((r) => Number(r.height));
  const agree = good.length > 0 && Math.max(...heights) - Math.min(...heights) <= slack;
  return {
    network, reports, operators: new Set(good.map((r) => r.node.operator)).size, agree
  };
}

/**
 * Whether `txid` is confirmed, checked locally: the Merkle branch from one
 * server against the block header (whose work is checked) of that block.
 */
export async function verifyTransactionInclusion (node: LightClientNode, txid: string, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<{ ok: boolean; height: number | null; blockHash: string | null; error: string | null }> {
  try {
    const proofResponse = await fetchImpl(`${node.url}/tx/${txid}/merkle-proof`, { redirect: 'error' });
    if (!proofResponse.ok) throw new Error(`HTTP ${proofResponse.status}: not confirmed or unknown`);
    const proof = await proofResponse.json();
    const height = Number(proof && proof.block_height);
    if (!Number.isInteger(height)) throw new Error('proof has no block height');
    const blockHash = (await getText(fetchImpl, `${node.url}/block-height/${height}`)).toLowerCase();
    const header = await getText(fetchImpl, `${node.url}/block/${blockHash}/header`);
    const checked = checkHeaderWork(header, node.network, blockHash);
    if (!checked.ok) throw new Error(checked.error);
    if (!checkMerkleProof(txid, proof, checked.header.merkleRoot)) throw new Error('Merkle proof does not match the block header');
    return {
      ok: true, height, blockHash, error: null
    };
  } catch (e: unknown) {
    return {
      ok: false, height: null, blockHash: null, error: e instanceof Error ? e.message : String(e)
    };
  }
}

/**
 * Light client networks for a chain name as Bitcoin Core or a Hub reports it
 * (`main`, `test`, `testnet4`, `signet`, …), in the order to try. Empty for
 * regtest and anything unknown: there are no public servers for those.
 */
export function lightClientNetworksFor (network: string | null | undefined): LightClientNetwork[] {
  const n = String(network || '').trim().toLowerCase();
  if (n === 'main' || n === 'mainnet' || n === 'bitcoin') return ['mainnet'];
  if (n === 'testnet4') return ['testnet4'];
  if (n === 'test' || n === 'testnet' || n === 'testnet3') return ['testnet', 'testnet4'];
  if (n === 'signet') return ['signet'];
  return [];
}

/**
 * Check a transaction's inclusion with the active servers of `network`, one
 * after another, until one answers with a proof that checks out.
 */
export async function verifyWithLightClients (
  nodes: LightClientNode[],
  network: string | null | undefined,
  txid: string,
  fetchImpl: FetchLike = fetch as unknown as FetchLike
): Promise<{ ok: boolean; height: number | null; server: string | null; error: string | null }> {
  const candidates = lightClientNetworksFor(network)
    .flatMap((n) => nodes.filter((node) => node.isActive && node.network === n));
  if (!candidates.length) {
    return {
      ok: false, height: null, server: null, error: 'No light client servers for this network'
    };
  }
  let error: string | null = null;
  for (const node of candidates) {
    // One server at a time: stop at the first proof that checks out.
    // eslint-disable-next-line no-await-in-loop
    const result = await verifyTransactionInclusion(node, txid, fetchImpl);
    if (result.ok) {
      return {
        ok: true, height: result.height, server: node.operator, error: null
      };
    }
    error = `${node.operator}: ${result.error}`;
  }
  return {
    ok: false, height: null, server: null, error
  };
}
