'use strict';

/**
 * The Passport contract: one signed Fabric chain per seed, kept on this
 * device. It is Passport's local Statechain and its audit trail. The spec is
 * `docs/PASSPORT_CONTRACT.md`.
 *
 * - **Genesis:** a `CONTRACT_PUBLISH` whose body is the `PassportContract`
 *   definition. It commits to the master public key and fingerprint and names
 *   account 0 on mainnet (`m/7777'/7777'/0'/0/0`) as the default public
 *   identity. The contract id is `new Actor(definition).id`, as with core
 *   document contracts. The default identity signs it, because nothing signs
 *   with the root key itself.
 * - **Entries:** `CONTRACT_MESSAGE` frames signed by the default identity.
 *   Each one's header `parent` is the previous frame id. Its body names the
 *   contract, an entry type, the state digest before (`basis`) and after
 *   (`digest`) the change, and the new `clock`. Every entry type maps to
 *   RFC6902 patches on a core `Chain.sidechain` state through
 *   {@link patchesFor}, so the chain replays and verifies from genesis
 *   ({@link verifyPassportContract}).
 * - **Nicknames:** `SET_ALIAS` carries a core `P2P_PEER_ALIAS` frame signed by
 *   that account's own identity key. That frame is ready to give to a peer as
 *   is (a core `Peer` binds the nickname to its signer and relays it), and it
 *   never reveals the master or the contract.
 *
 * The genesis ties every account to one master public key, so the contract
 * stays on this device. Only alias frames and created messages are meant to
 * be shared.
 *
 * Pure apart from `@fabric/core`. Storage is in `statechainStore.ts`.
 */

import { createHash, randomBytes } from 'crypto';
import type { ClassifiedFabricMessage, FabricMessageKind } from './fabricMessageKinds';
import { inspectFabricFrame, xOnlyPubkey, type InspectedFabricMessage } from './fabricPasteMessage';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('./loadFabricPassport');

export const PASSPORT_CONTRACT_TYPE = 'PassportContract';
export const PASSPORT_CONTRACT_VERSION = 1;
/** The default public identity: the first child account, on mainnet. */
export const DEFAULT_IDENTITY = Object.freeze({ account: 0, network: 'mainnet' });

/** Entry types of a Passport contract (the `type` of each `CONTRACT_MESSAGE` body). */
export const PASSPORT_ENTRY_TYPES = Object.freeze([
  'REGISTER_ACCOUNT',
  'SET_ALIAS',
  'CREATE_MESSAGE',
  'ADOPT_MESSAGE',
  'REMOVE_MESSAGE',
  'LINK_PEER',
  'UNLINK_PEER'
] as const);
export type PassportEntryType = typeof PASSPORT_ENTRY_TYPES[number];

/** Most adopted messages kept (each holds its frame). */
export const STATECHAIN_MAX_MESSAGES = 500;
/** Most frames in one contract. An audit trail drops nothing, so it refuses entries once full. */
export const PASSPORT_CONTRACT_MAX_FRAMES = 5000;
/** Core `P2P_PEER_ALIAS_MAX_CHARS`. */
export const ALIAS_MAX_CHARS = 64;

type AccountPair = { account: number; network: string };

export interface PassportAccountRecord {
  account: number;
  network: string;
  /** Identity pubkey, compressed hex. */
  identity: string;
  /** Cosigner pubkey, compressed hex. */
  cosigner: string;
  registeredAt: string;
  alias?: { name: string; frame: string; at: string };
}

export interface StatechainMessageRecord {
  /** Frame id: SHA-256 of the frame bytes, hex. */
  id: string;
  uri: string;
  kind: FabricMessageKind;
  label: string;
  title: string;
  type: string;
  author: string | null;
  hash: string;
  created: string | null;
  adoptedAt: string;
}

export interface CreatedMessageRecord {
  id: string;
  uri: string;
  type: string;
  /** Account (`network:account`) whose identity signed it. */
  by: string;
  at: string;
}

/** One way a peer came to see one of our identities. */
export interface PeerLinkRecord {
  /** `site` (web sign-in), `peer` (peer session), `relay` (Connect & register), or `signer`. */
  kind: string;
  origin: string | null;
  account: number;
  network: string;
  /** `main`, `pairwise`, or `linked`. */
  identity: string;
  /** Our identity pubkey the peer saw. */
  pubkey: string | null;
  at: string;
}

/** A peer in the contract: its key (x-only), or `web:<origin>` when it never presented one. */
export interface PeerRecord {
  id: string;
  key: string | null;
  /** Link id → link. */
  links: Record<string, PeerLinkRecord>;
}

export interface PassportContractContent {
  passport?: {
    contract: string;
    master: { pubkey: string; fingerprint: string };
    identity: { pubkey: string; account: number; network: string };
  };
  accounts?: Record<string, PassportAccountRecord>;
  messages?: Record<string, StatechainMessageRecord>;
  created?: Record<string, CreatedMessageRecord>;
  peers?: Record<string, PeerRecord>;
}

export interface PassportState {
  version: number;
  clock: number;
  content: PassportContractContent;
}

/** One frame of the chain as the audit trail shows it. `uri` is the source of truth. */
export interface PassportFrameRecord {
  id: string;
  uri: string;
  type: typeof PASSPORT_CONTRACT_TYPE | PassportEntryType;
  clock: number;
  digest: string;
  at: string;
  summary: string;
  /** Adopted, removed, or created message id, when the entry is about one. */
  subject?: string;
  /** Account (`network:account`), when the entry is about one. */
  pair?: string;
  /** Peer id, when the entry is about one. */
  peer?: string;
}

export interface PassportContractChain {
  type: 'PassportContractChain';
  v: 1;
  contract: string;
  master: { pubkey: string; fingerprint: string };
  /** Default identity pubkey (compressed hex): signs every frame. */
  identity: string;
  head: string;
  state: PassportState;
  frames: PassportFrameRecord[];
}

export interface PassportContractDefinition {
  type: typeof PASSPORT_CONTRACT_TYPE;
  v: number;
  name: string;
  master: { pubkey: string; fingerprint: string };
  identity: { pubkey: string; id: string; path: string; account: number; network: string; cosigner: string };
  members: { signers: string[]; threshold: number };
  primitives: { messageTypes: string[] };
  created: string;
  nonce: string;
}

function need () {
  if (!core.Message || !core.Key || !core.accountKeys || !core.Actor || !core.fabricUri || !core.statechain) {
    throw new Error('The Passport contract needs a newer @fabric/core in this build.');
  }
  return core;
}

export function passportContractAvailable (): boolean {
  return !!(core.Message && core.Key && core.accountKeys && core.Actor && core.fabricUri && core.statechain);
}

/** `network:account`, the vault's pair key. */
export function pairId (pair: AccountPair): string {
  return `${String(pair.network)}:${Number(pair.account)}`;
}

function derive (master: string, pair: AccountPair) {
  return need().accountKeys.deriveAccount(master, { account: pair.account, network: pair.network });
}

/** Master public key (compressed hex) and BIP32 fingerprint (8 hex) of a master xprv. */
export function passportMasterInfo (master: string): { pubkey: string; fingerprint: string } {
  const c = need();
  const root = new c.Key({ xprv: c.accountKeys.normalizeMasterXprv(master) });
  // As an unsigned 32-bit number, the way BIP32 writes fingerprints.
  const raw = Number(root.master && root.master.fingerprint);
  const fp = Number.isFinite(raw) ? ((Math.trunc(raw) % 0x100000000) + 0x100000000) % 0x100000000 : 0;
  return { pubkey: String(root.pubkey).toLowerCase(), fingerprint: fp.toString(16).padStart(8, '0') };
}

function uriOf (message: any): string {
  return need().fabricUri.encodeFabricUri(message);
}

function idOfUri (uri: string): string {
  const c = need();
  const parsed = c.fabricUri.parseFabricUriBytes(String(uri || '').trim());
  if (!parsed.ok) throw new Error(parsed.error || 'not a fabric: message');
  return String(c.Message.frameIdOf(parsed.buffer)).toLowerCase();
}

/** Frame id of a `fabric:` string's bytes (SHA-256, hex). */
export function frameId (uri: string): string {
  return idOfUri(uri);
}

function bytesOf (uri: string): Buffer {
  const parsed = need().fabricUri.parseFabricUriBytes(String(uri || '').trim());
  if (!parsed.ok) throw new Error(parsed.error || 'not a fabric: message');
  return parsed.buffer;
}

/** The typed-field body of a frame as JSON, or null. */
function bodyOf (uri: string): Record<string, any> | null {
  const c = need();
  try {
    const parsed = c.Message.tryParseLegacyBody(c.Message.fromBuffer(bytesOf(uri)));
    return parsed && parsed.ok && parsed.value && typeof parsed.value === 'object' ? parsed.value : null;
  } catch (_) {
    return null;
  }
}

function wireName (uri: string): string {
  const c = need();
  const opcode = bytesOf(uri).readUInt32BE(72);
  return String(c.Message.canonicalTypeName(opcode) || '');
}

function sidechain () {
  return need().statechain;
}

function digestOf (state: PassportState): string {
  return sidechain().stateDigest(state);
}

function apply (state: PassportState, patches: object[]) {
  const result = sidechain().applyPatchesToState(state, patches);
  if (!result.ok) throw new Error(result.error || 'Passport contract patch failed');
  return result as { state: PassportState; basisDigest: string; newDigest: string };
}

/** A nickname as core accepts it in `P2P_PEER_ALIAS`, or throws. */
export function normalizeAlias (name: unknown): string {
  const alias = String(name ?? '').trim();
  if (!alias) throw new Error('Enter a nickname.');
  if (alias.length > ALIAS_MAX_CHARS) throw new Error(`Nicknames are limited to ${ALIAS_MAX_CHARS} characters.`);
  if (alias.startsWith('{') || alias.startsWith('[')) throw new Error('A nickname cannot start with { or [.');
  return alias;
}

/**
 * The core `P2P_PEER_ALIAS` frame for `name`, signed by the account's identity
 * key: what a peer receives when Passport shares the nickname.
 */
export function buildAliasFrame (master: string, pair: AccountPair, name: string): string {
  const c = need();
  const alias = normalizeAlias(name);
  const message = c.Message.fromVector(['P2P_PEER_ALIAS', alias]);
  message.signWithKey(derive(master, pair).identity.key);
  return uriOf(message);
}

/** Checks an alias frame: signed by `identity`, body is `name`. */
export function checkAliasFrame (uri: string, identity: string, name: string): string | null {
  let inspected;
  try {
    inspected = inspectFabricFrame(bytesOf(uri));
  } catch (err: unknown) {
    return err instanceof Error ? err.message : 'unreadable alias frame';
  }
  if (!inspected.ok) return inspected.error;
  if (!inspected.verified) return 'alias frame does not verify';
  if (!/P2P_PEER_ALIAS$/.test(wireName(uri))) return 'alias frame is not P2P_PEER_ALIAS';
  if (inspected.author !== xOnlyPubkey(identity)) return 'alias frame is not signed by the account';
  if (inspected.bodyText !== name) return 'alias frame names another nickname';
  return null;
}

/** The `PassportContract` definition (the genesis body). */
export function buildPassportDefinition (master: string, opts: { now?: number; nonce?: string } = {}): PassportContractDefinition {
  const d = derive(master, DEFAULT_IDENTITY);
  const identity = String(d.identity.pubkey).toLowerCase();
  const nonce = opts.nonce != null ? String(opts.nonce).toLowerCase() : randomBytes(16).toString('hex');
  if (!/^[0-9a-f]{32}$/.test(nonce)) throw new Error('nonce must be 32 hex characters');
  return {
    type: PASSPORT_CONTRACT_TYPE,
    v: PASSPORT_CONTRACT_VERSION,
    name: 'Passport',
    master: passportMasterInfo(master),
    identity: {
      pubkey: identity,
      id: String(d.identity.id),
      path: String(d.identity.path),
      account: DEFAULT_IDENTITY.account,
      network: DEFAULT_IDENTITY.network,
      cosigner: String(d.cosigner.pubkey).toLowerCase()
    },
    members: { signers: [xOnlyPubkey(identity) as string], threshold: 1 },
    primitives: { messageTypes: [...PASSPORT_ENTRY_TYPES] },
    created: new Date(Number.isFinite(opts.now) ? Number(opts.now) : Date.now()).toISOString(),
    nonce
  };
}

export function passportContractId (definition: PassportContractDefinition): string {
  return String(new (need().Actor)(definition).id).toLowerCase();
}

/** State right after genesis: the passport record and account 0. */
function genesisState (contract: string, def: PassportContractDefinition) {
  const account0: PassportAccountRecord = {
    account: def.identity.account,
    network: def.identity.network,
    identity: def.identity.pubkey,
    cosigner: def.identity.cosigner,
    registeredAt: def.created
  };
  return apply(sidechain().createInitialState(), [
    {
      op: 'add',
      path: '/passport',
      value: {
        contract,
        master: def.master,
        identity: { pubkey: def.identity.pubkey, account: def.identity.account, network: def.identity.network }
      }
    },
    { op: 'add', path: '/accounts', value: { [pairId(def.identity)]: account0 } },
    { op: 'add', path: '/messages', value: {} },
    { op: 'add', path: '/created', value: {} }
  ]);
}

/** A new contract: the signed genesis and the state it starts. */
export function createPassportContract (master: string, opts: { now?: number; nonce?: string } = {}): PassportContractChain {
  const c = need();
  const def = buildPassportDefinition(master, opts);
  const contract = passportContractId(def);
  const message = c.Message.fromLegacyBody('CONTRACT_PUBLISH', def);
  message.signWithKey(derive(master, DEFAULT_IDENTITY).identity.key);
  const uri = uriOf(message);
  const id = idOfUri(uri);
  const g = genesisState(contract, def);
  return {
    type: 'PassportContractChain',
    v: 1,
    contract,
    master: def.master,
    identity: def.identity.pubkey,
    head: id,
    state: g.state,
    frames: [{
      id,
      uri,
      type: PASSPORT_CONTRACT_TYPE,
      clock: g.state.clock,
      digest: g.newDigest,
      at: def.created,
      summary: 'Passport created: master key and default identity (account 0)',
      pair: pairId(def.identity)
    }]
  };
}

/** A stored value read back, or null when it is not a contract chain for `master`. */
export function readPassportContract (value: unknown, master?: { pubkey: string } | null): PassportContractChain | null {
  const v = value as PassportContractChain | null;
  if (!v || v.type !== 'PassportContractChain' || v.v !== 1 || !/^[0-9a-f]{64}$/.test(String(v.contract)) ||
      !v.state || typeof v.state !== 'object' || !Array.isArray(v.frames) || !v.frames.length || !v.master) {
    return null;
  }
  if (master && v.master.pubkey !== master.pubkey) return null;
  return v;
}

/** RFC6901 escaping for one path segment (peer ids hold origins). */
function pointer (segment: string): string {
  return String(segment).replace(/~/g, '~0').replace(/\//g, '~1');
}

/** Stable id of a peer link: what was shown, to whom, from where. */
export function peerLinkId (link: Pick<PeerLinkRecord, 'kind' | 'origin' | 'account' | 'network' | 'identity' | 'pubkey'>): string {
  const text = [link.kind, link.origin || '', `${link.network}:${link.account}`, link.identity, String(link.pubkey || '').toLowerCase()].join('\n');
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32);
}

/**
 * Patches for one entry body against `content`. Shared by appending and
 * verifying, so a replay reaches the same state.
 */
export function patchesFor (content: PassportContractContent, body: Record<string, any>): object[] {
  const accounts = content.accounts || {};
  switch (body.type as PassportEntryType) {
    case 'REGISTER_ACCOUNT': {
      const a = body.account || {};
      const key = pairId(a);
      if (accounts[key]) throw new Error(`account ${key} is already registered`);
      const record: PassportAccountRecord = {
        account: Number(a.account),
        network: String(a.network),
        identity: String(a.identity),
        cosigner: String(a.cosigner),
        registeredAt: String(body.at)
      };
      return [{ op: 'add', path: `/accounts/${key}`, value: record }];
    }
    case 'SET_ALIAS': {
      const a = body.alias || {};
      const key = pairId(a);
      if (!accounts[key]) throw new Error(`account ${key} is not registered`);
      return [{ op: 'add', path: `/accounts/${key}/alias`, value: { name: String(a.name), frame: String(a.frame), at: String(body.at) } }];
    }
    case 'CREATE_MESSAGE': {
      const m = body.message || {};
      const record: CreatedMessageRecord = {
        id: String(m.id), uri: String(m.uri), type: String(m.type), by: String(m.by), at: String(body.at)
      };
      return [{ op: 'add', path: `/created/${record.id}`, value: record }];
    }
    case 'ADOPT_MESSAGE': {
      const m = body.message || {};
      if (content.messages && content.messages[m.id]) throw new Error('message already adopted');
      return [{ op: 'add', path: `/messages/${String(m.id)}`, value: m }];
    }
    case 'REMOVE_MESSAGE': {
      const id = String((body.message || {}).id);
      if (!content.messages || !content.messages[id]) throw new Error('message is not adopted');
      return [{ op: 'remove', path: `/messages/${id}` }];
    }
    case 'LINK_PEER': {
      const p = body.peer || {};
      const id = String(p.id);
      const link: PeerLinkRecord = {
        kind: String(p.kind),
        origin: p.origin == null ? null : String(p.origin),
        account: Number(p.account),
        network: String(p.network),
        identity: String(p.identity),
        pubkey: p.pubkey == null ? null : String(p.pubkey),
        at: String(body.at)
      };
      const lid = peerLinkId(link);
      const peers = content.peers;
      const patches: object[] = [];
      if (!peers) patches.push({ op: 'add', path: '/peers', value: {} });
      const existing = peers && peers[id];
      if (!existing) {
        patches.push({ op: 'add', path: `/peers/${pointer(id)}`, value: { id, key: p.key == null ? null : String(p.key), links: { [lid]: link } } });
      } else if (existing.links[lid]) {
        throw new Error('peer link is already recorded');
      } else {
        patches.push({ op: 'add', path: `/peers/${pointer(id)}/links/${lid}`, value: link });
      }
      return patches;
    }
    case 'UNLINK_PEER': {
      const id = String((body.peer || {}).id);
      if (!content.peers || !content.peers[id]) throw new Error('peer is not linked');
      return [{ op: 'remove', path: `/peers/${pointer(id)}` }];
    }
    default:
      throw new Error(`unknown Passport entry type: ${String(body.type)}`);
  }
}

function append (
  chain: PassportContractChain,
  master: string,
  type: PassportEntryType,
  fields: Record<string, unknown>,
  meta: { summary: string; subject?: string; pair?: string; peer?: string },
  now: number
): PassportContractChain {
  const c = need();
  if (passportMasterInfo(master).pubkey !== chain.master.pubkey) throw new Error('This contract belongs to another master key.');
  if (chain.frames.length >= PASSPORT_CONTRACT_MAX_FRAMES) {
    throw new Error(`Your Passport contract holds ${PASSPORT_CONTRACT_MAX_FRAMES} entries, its limit.`);
  }
  const at = new Date(now).toISOString();
  const draft = {
    contract: chain.contract, type, v: PASSPORT_CONTRACT_VERSION, at, ...fields
  };
  const result = apply(chain.state, patchesFor(chain.state.content, draft));
  const body = {
    ...draft, clock: result.state.clock, basis: result.basisDigest, digest: result.newDigest
  };
  const message = c.Message.fromLegacyBody('CONTRACT_MESSAGE', body);
  message.parent = chain.head;
  message.signWithKey(derive(master, DEFAULT_IDENTITY).identity.key);
  const uri = uriOf(message);
  const id = idOfUri(uri);
  return {
    ...chain,
    head: id,
    state: result.state,
    frames: chain.frames.concat({
      id, uri, type, clock: result.state.clock, digest: result.newDigest, at, ...meta
    })
  };
}

export function accountRecord (chain: PassportContractChain, pair: AccountPair): PassportAccountRecord | null {
  const accounts = chain.state.content.accounts || {};
  return accounts[pairId(pair)] || null;
}

/** `REGISTER_ACCOUNT`: an account (pair) opened from this seed. */
export function registerAccount (chain: PassportContractChain, master: string, pair: AccountPair, now: number = Date.now()): PassportContractChain {
  const d = derive(master, pair);
  const account = {
    account: d.account,
    network: d.network,
    identity: String(d.identity.pubkey).toLowerCase(),
    cosigner: String(d.cosigner.pubkey).toLowerCase()
  };
  return append(chain, master, 'REGISTER_ACCOUNT', { account }, {
    summary: `Account #${account.account} on ${account.network} registered`,
    pair: pairId(account)
  }, now);
}

/** `SET_ALIAS`: nickname an account, carrying its gossip-ready `P2P_PEER_ALIAS` frame. */
export function setAccountAlias (
  chain: PassportContractChain,
  master: string,
  pair: AccountPair,
  name: string,
  now: number = Date.now()
): PassportContractChain {
  const alias = normalizeAlias(name);
  const record = accountRecord(chain, pair);
  if (!record) throw new Error('Register the account first.');
  if (record.alias && record.alias.name === alias) return chain;
  const frame = buildAliasFrame(master, pair, alias);
  return append(chain, master, 'SET_ALIAS', {
    alias: {
      account: record.account, network: record.network, name: alias, frame
    }
  }, { summary: `Account #${record.account} on ${record.network} nicknamed “${alias}”`, pair: pairId(record) }, now);
}

/** `CREATE_MESSAGE`: a message this Passport signed with Create Message. */
export function recordCreatedMessage (
  chain: PassportContractChain,
  master: string,
  created: InspectedFabricMessage,
  by: AccountPair,
  now: number = Date.now()
): PassportContractChain {
  const id = idOfUri(created.uri);
  if (chain.state.content.created && chain.state.content.created[id]) return chain;
  return append(chain, master, 'CREATE_MESSAGE', {
    message: {
      id, uri: created.uri, type: created.type, by: pairId(by)
    }
  }, { summary: `Created a ${created.type}`, subject: id, pair: pairId(by) }, now);
}

export function listMessages (chain: PassportContractChain): StatechainMessageRecord[] {
  const messages = chain.state.content.messages || {};
  return Object.values(messages).sort((a, b) => String(b.adoptedAt).localeCompare(String(a.adoptedAt)));
}

export function hasMessage (chain: PassportContractChain, id: string): boolean {
  const messages = chain.state.content.messages;
  return !!(messages && Object.prototype.hasOwnProperty.call(messages, String(id).toLowerCase()));
}

/**
 * `ADOPT_MESSAGE`: keep a verified message. Only a signed message whose every
 * check passed can be adopted, and an expired invitation cannot.
 */
export function adoptMessage (
  chain: PassportContractChain,
  master: string,
  inspected: InspectedFabricMessage,
  kind: ClassifiedFabricMessage,
  now: number = Date.now()
): { chain: PassportContractChain; adopted: boolean; record: StatechainMessageRecord } {
  if (!inspected.verified) throw new Error('Only a verified message can be adopted.');
  if (kind.expired) throw new Error('This invitation has expired.');
  const id = idOfUri(inspected.uri);
  const existing = chain.state.content.messages && chain.state.content.messages[id];
  if (existing) return { chain, adopted: false, record: existing };
  if (listMessages(chain).length >= STATECHAIN_MAX_MESSAGES) {
    throw new Error(`Your Statechain holds ${STATECHAIN_MAX_MESSAGES} messages; remove some first.`);
  }
  const record: StatechainMessageRecord = {
    id,
    uri: inspected.uri,
    kind: kind.kind,
    label: kind.label,
    title: kind.title,
    type: inspected.type,
    author: inspected.author,
    hash: inspected.hash,
    created: inspected.created,
    adoptedAt: new Date(now).toISOString()
  };
  const next = append(chain, master, 'ADOPT_MESSAGE', { message: record }, {
    summary: `Adopted ${kind.label}: ${kind.title}`,
    subject: id
  }, now);
  return { chain: next, adopted: true, record };
}

/** `REMOVE_MESSAGE`: drop an adopted message (its adoption stays in the audit trail). */
export function removeMessage (chain: PassportContractChain, master: string, id: string, now: number = Date.now()): PassportContractChain {
  const key = String(id || '').toLowerCase();
  const record = chain.state.content.messages && chain.state.content.messages[key];
  if (!record) return chain;
  return append(chain, master, 'REMOVE_MESSAGE', { message: { id: key } }, {
    summary: `Removed ${record.label}: ${record.title}`,
    subject: key
  }, now);
}

export type PeerLinkInput = {
  /** The peer's key (x-only or compressed), or null for the legacy web. */
  key: string | null;
  kind: 'site' | 'peer' | 'relay' | 'signer';
  origin: string | null;
  account: number;
  network: string;
  identity: 'main' | 'pairwise' | 'linked';
  pubkey: string | null;
  /** Shown in the audit trail. */
  label?: string | null;
};

function xOnlyOrNull (value: unknown): string | null {
  return value ? xOnlyPubkey(String(value)) : null;
}

/** The contract's peer id: x-only key, or `web:<origin>`. Matches `peerBook.peerId`. */
export function contractPeerId (key: unknown, origin: string | null): string {
  return xOnlyOrNull(key) || `web:${origin || 'unknown'}`;
}

export function listPeers (chain: PassportContractChain): PeerRecord[] {
  return Object.values(chain.state.content.peers || {});
}

/**
 * `LINK_PEER`: record that a peer saw one of our identities. Only a new link
 * (peer, kind, origin, account, identity, key) adds an entry; repeating a
 * sign-in returns the same chain.
 */
export function linkPeer (chain: PassportContractChain, master: string, input: PeerLinkInput, now: number = Date.now()): PassportContractChain {
  const id = contractPeerId(input.key, input.origin);
  const key = xOnlyOrNull(input.key);
  const pubkey = input.pubkey ? String(input.pubkey).toLowerCase() : null;
  const link = {
    kind: input.kind,
    origin: input.origin,
    account: input.account,
    network: input.network,
    identity: input.identity,
    pubkey
  };
  const existing = chain.state.content.peers && chain.state.content.peers[id];
  if (existing && existing.links[peerLinkId(link)]) return chain;
  const who = input.label || input.origin || (key ? `peer ${key.slice(0, 8)}…` : 'a peer');
  const SHOWN: Record<string, string> = { main: 'main identity', pairwise: 'own identity for it' };
  const shown = SHOWN[input.identity] || 'a linked signer';
  const verb = input.kind === 'relay' ? 'Registered with' : 'Signed in to';
  return append(chain, master, 'LINK_PEER', { peer: { id, key, ...link } }, {
    summary: `${verb} ${who} (${shown}, ${input.network}:${input.account})`,
    peer: id,
    pair: `${input.network}:${input.account}`
  }, now);
}

/** `UNLINK_PEER`: forget a peer (its links stay in the audit trail). */
export function unlinkPeer (chain: PassportContractChain, master: string, id: string, label?: string | null, now: number = Date.now()): PassportContractChain {
  if (!chain.state.content.peers || !chain.state.content.peers[id]) return chain;
  return append(chain, master, 'UNLINK_PEER', { peer: { id } }, {
    summary: `Forgot ${label || id}`,
    peer: id
  }, now);
}

/**
 * Register every vault account the contract lacks, and record a nickname for
 * each account whose name differs from its alias (default names are not
 * nicknames). Returns the same chain when nothing changed.
 */
export function reconcileAccounts (
  chain: PassportContractChain,
  master: string,
  accounts: Array<AccountPair & { label?: string }>,
  now: number = Date.now()
): PassportContractChain {
  let next = chain;
  for (const view of accounts) {
    if (!accountRecord(next, view)) next = registerAccount(next, master, view, now);
    const label = String(view.label || '').trim();
    if (!label || label === `Account ${view.account}`) continue;
    let alias: string;
    try {
      alias = normalizeAlias(label);
    } catch (_) {
      continue;
    }
    const record = accountRecord(next, view);
    if (record && (!record.alias || record.alias.name !== alias)) next = setAccountAlias(next, master, view, alias, now);
  }
  return next;
}

/** Audit trail, newest first. */
export function auditTrail (chain: PassportContractChain): PassportFrameRecord[] {
  return chain.frames.slice().reverse();
}

export function passportDigest (chain: PassportContractChain): string {
  return digestOf(chain.state);
}

export type PassportContractCheck = { ok: true; frames: number; digest: string } | { ok: false; index: number; error: string };

/**
 * Replay the chain from genesis: every frame verifies and is signed by the
 * default identity, each entry chains to the previous frame, commits to the
 * state before and after it, and the final state is the stored one. With
 * `master`, also checks that the genesis names that master.
 */
export function verifyPassportContract (chain: PassportContractChain, master?: string | null): PassportContractCheck {
  try {
    need();
  } catch (err: unknown) {
    return { ok: false, index: -1, error: err instanceof Error ? err.message : String(err) };
  }
  const fail = (index: number, error: string): PassportContractCheck => ({ ok: false, index, error });
  if (!chain || !chain.frames || !chain.frames.length) return fail(-1, 'empty contract');
  const g = chain.frames[0];
  let def: PassportContractDefinition | null;
  let inspected;
  try {
    inspected = inspectFabricFrame(bytesOf(g.uri));
    def = bodyOf(g.uri) as PassportContractDefinition | null;
  } catch (err: unknown) {
    return fail(0, err instanceof Error ? err.message : 'unreadable genesis');
  }
  if (!inspected.ok || !inspected.verified) return fail(0, 'genesis does not verify');
  if (!/CONTRACT_PUBLISH$/.test(wireName(g.uri))) return fail(0, 'genesis is not a CONTRACT_PUBLISH');
  if (!def || def.type !== PASSPORT_CONTRACT_TYPE) return fail(0, 'genesis is not a Passport contract');
  if (passportContractId(def) !== chain.contract) return fail(0, 'contract id does not match the genesis');
  const signer = xOnlyPubkey(def.identity && def.identity.pubkey);
  if (!signer || inspected.author !== signer) return fail(0, 'genesis is not signed by the default identity');
  if (def.master.pubkey !== chain.master.pubkey || def.identity.pubkey !== chain.identity) return fail(0, 'genesis does not match the stored contract');
  if (master) {
    try {
      if (passportMasterInfo(master).pubkey !== def.master.pubkey) return fail(0, 'genesis names another master key');
      if (String(derive(master, DEFAULT_IDENTITY).identity.pubkey).toLowerCase() !== def.identity.pubkey) {
        return fail(0, 'default identity does not derive from this master');
      }
    } catch (err: unknown) {
      return fail(0, err instanceof Error ? err.message : String(err));
    }
  }
  let state: PassportState;
  let previous: string;
  try {
    state = genesisState(chain.contract, def).state;
    previous = idOfUri(g.uri);
  } catch (err: unknown) {
    return fail(0, err instanceof Error ? err.message : String(err));
  }
  if (g.id !== previous) return fail(0, 'genesis id does not match its frame');
  for (let i = 1; i < chain.frames.length; i++) {
    const f = chain.frames[i];
    try {
      const check = inspectFabricFrame(bytesOf(f.uri));
      if (!check.ok || !check.verified) return fail(i, 'frame does not verify');
      if (check.author !== signer) return fail(i, 'frame is not signed by the default identity');
      if (check.parent !== previous) return fail(i, 'frame does not chain to the previous one');
      if (!/CONTRACT_MESSAGE$/.test(wireName(f.uri))) return fail(i, 'frame is not a CONTRACT_MESSAGE');
      const body = bodyOf(f.uri);
      if (!body || body.contract !== chain.contract) return fail(i, 'frame names another contract');
      if (body.basis !== digestOf(state)) return fail(i, 'frame was made on another state');
      if (body.type === 'SET_ALIAS') {
        const a = body.alias || {};
        const record = (state.content.accounts || {})[pairId(a)];
        const problem = record ? checkAliasFrame(a.frame, record.identity, a.name) : 'account is not registered';
        if (problem) return fail(i, problem);
      }
      const result = apply(state, patchesFor(state.content, body));
      if (result.newDigest !== body.digest || result.state.clock !== body.clock) return fail(i, 'frame commits to another state');
      state = result.state;
      previous = idOfUri(f.uri);
      if (f.id !== previous) return fail(i, 'frame id does not match its frame');
    } catch (err: unknown) {
      return fail(i, err instanceof Error ? err.message : String(err));
    }
  }
  if (previous !== chain.head) return fail(chain.frames.length - 1, 'head is not the last frame');
  const digest = digestOf(state);
  if (digest !== digestOf(chain.state)) return fail(chain.frames.length - 1, 'stored state differs from the replay');
  return { ok: true, frames: chain.frames.length, digest };
}

/** An entry frame's parsed body, for display. */
export function entryBody (frame: PassportFrameRecord): Record<string, any> | null {
  try {
    return bodyOf(frame.uri);
  } catch (_) {
    return null;
  }
}
