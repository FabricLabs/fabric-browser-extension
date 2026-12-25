'use strict';

/**
 * The contracts this Passport knows, for Settings → Fabric → Contracts.
 *
 * - **Passport contract:** always first. It is this device's own signed chain
 *   (`passportContract.ts`), so it is always there once Passport exists.
 * - **Federations:** the named federations a cosigner key of this Passport was
 *   invited to, from the saved federation member state (`services/federations.ts`):
 *   accepted (member), invited, or declined.
 * - **Application contracts:** every other contract a message Passport holds
 *   names (a GoonCitizen group offer or invite, a Sensemaker message, any
 *   `CONTRACT_MESSAGE` / `CONTRACT_PUBLISH` whose body carries its contract id).
 *   Messages naming a federation join that federation's entry.
 *
 * Only what Passport holds is listed: nothing here comes from a site's say-so.
 * Names for application contracts can come from a Hub that tracks them
 * (`GET <hub>/contracts/:id`, {@link fetchContractName}); without one the id is
 * shown.
 *
 * Pure apart from {@link fetchContractName}.
 */

import type { FederationMemberState, FederationRecord } from '../services/federations';
import type { StatechainMessageRecord, CreatedMessageRecord } from './passportContract';

export type ContractKind = 'passport' | 'federation' | 'application';
/**
 * - `owner`: Passport's own contract.
 * - `member`, `invited`, `declined`: this Passport's answer to a federation.
 * - `participant`: Passport holds messages of it.
 */
export type ContractRole = 'owner' | 'member' | 'invited' | 'declined' | 'participant';

export interface ContractMessageRef {
  /** Frame id. */
  id: string;
  title: string;
  label: string;
  author: string | null;
  at: string | null;
}

export interface ContractFederationSummary {
  threshold: number | null;
  signers: number;
  vaultAddress: string | null;
  network: string | null;
  withdrawals: number;
  pendingWithdrawals: number;
  /** x-only key of this Passport's member. */
  memberKey: string;
}

export interface ContractEntry {
  id: string;
  kind: ContractKind;
  name: string | null;
  role: ContractRole;
  messages: ContractMessageRef[];
  /** Latest thing seen of it (ISO). */
  lastAt: string | null;
  /** Passport contract only: frames and state digest. */
  frames?: number;
  digest?: string;
  created?: number;
  federation?: ContractFederationSummary;
}

/** What a message's body says it belongs to. */
export interface MessageContractRefs {
  contractId: string | null;
  federationId: string | null;
  /** A name the message gives the contract (a publish, an invite). */
  name: string | null;
}

const ID = /^[0-9a-f]{12,128}$/i;

function idOf (value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return ID.test(v) ? v.toLowerCase() : null;
}

function str (value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : null;
}

/** The contract or federation a (parsed) message body names, if any. */
export function messageContractRefs (body: unknown, wireType: string | null = null): MessageContractRefs {
  const out: MessageContractRefs = { contractId: null, federationId: null, name: null };
  if (!body || typeof body !== 'object') return out;
  const b = body as Record<string, any>;
  const object = b.object && typeof b.object === 'object' ? b.object : null;
  const layers = [b, object].filter(Boolean) as Record<string, any>[];
  for (const layer of layers) {
    out.federationId = out.federationId || idOf(layer.federationId);
    out.contractId = out.contractId || idOf(layer.contractId) || idOf(layer.contract);
  }
  if (wireType === 'CONTRACT_PUBLISH') {
    out.contractId = out.contractId || idOf(b.id);
    out.name = str(b.name) || (b.definition && str(b.definition.name)) || null;
  }
  if (!out.name && (b.type === 'FederationContractInvite' || (object && object.type === 'FederationContractInvite'))) {
    const invite = b.type === 'FederationContractInvite' ? b : object;
    out.name = str(invite.contractName) || null;
  }
  if (out.federationId && out.contractId === out.federationId) out.contractId = null;
  return out;
}

function later (a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

function isoOf (ms: unknown): string | null {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

function federationRole (record: FederationRecord): ContractRole {
  if (record.status === 'accepted') return 'member';
  if (record.status === 'declined') return 'declined';
  return 'invited';
}

function federationSummary (record: FederationRecord, memberKey: string): ContractFederationSummary {
  const d = record.descriptor && typeof record.descriptor === 'object' ? record.descriptor : {};
  const validators = Array.isArray(d.validators) ? d.validators : [];
  const withdrawals = Object.values(record.withdrawals || {});
  return {
    threshold: Number.isInteger(d.threshold) ? d.threshold : null,
    signers: validators.length || (record.members || []).length,
    vaultAddress: record.vaultAddress || null,
    network: typeof d.network === 'string' ? d.network : null,
    withdrawals: withdrawals.length,
    pendingWithdrawals: withdrawals.filter((w) => w.status === 'pending').length,
    memberKey
  };
}

const ROLE_RANK: Record<ContractRole, number> = {
  owner: 0, member: 1, invited: 2, participant: 3, declined: 4
};

export interface ContractIndexInput {
  passport: {
    id: string;
    frames: number;
    digest: string;
    messages: StatechainMessageRecord[];
    created: CreatedMessageRecord[];
  } | null;
  /** Each held message with what its body names (see {@link messageContractRefs}). */
  messages: Array<{ record: StatechainMessageRecord; refs: MessageContractRefs }>;
  federations: FederationMemberState[];
  /** Names looked up elsewhere (a Hub), by contract id. */
  names?: Record<string, string>;
}

/** Every contract Passport knows: its own first, then federations and applications, latest first. */
export function buildContractIndex (input: ContractIndexInput): ContractEntry[] {
  const out = new Map<string, ContractEntry>();
  const names = input.names || {};

  if (input.passport) {
    const p = input.passport;
    const last = [...p.messages.map((m) => m.adoptedAt), ...p.created.map((c) => c.at)].reduce<string | null>(later, null);
    out.set(p.id, {
      id: p.id,
      kind: 'passport',
      name: 'Passport contract',
      role: 'owner',
      messages: [],
      lastAt: last,
      frames: p.frames,
      digest: p.digest,
      created: p.created.length
    });
  }

  for (const state of input.federations || []) {
    if (!state || !state.records) continue;
    for (const record of Object.values(state.records)) {
      const id = idOf(record.id);
      if (!id) continue;
      const role = federationRole(record);
      const prior = out.get(id);
      if (prior && ROLE_RANK[prior.role] <= ROLE_RANK[role]) continue;
      out.set(id, {
        id,
        kind: 'federation',
        name: record.name || (prior && prior.name) || null,
        role,
        messages: prior ? prior.messages : [],
        lastAt: later(prior ? prior.lastAt : null, isoOf(record.updatedAt) || isoOf(record.createdAt)),
        federation: federationSummary(record, String(state.pubkey || ''))
      });
    }
  }

  for (const { record, refs } of input.messages || []) {
    const id = refs.federationId || refs.contractId;
    if (!id || (input.passport && id === input.passport.id)) continue;
    const kind: ContractKind = refs.federationId ? 'federation' : 'application';
    const entry = out.get(id) || {
      id, kind, name: null, role: 'participant' as ContractRole, messages: [], lastAt: null
    };
    if (!entry.messages.some((m) => m.id === record.id)) {
      entry.messages.push({
        id: record.id, title: record.title, label: record.label, author: record.author, at: record.created || record.adoptedAt
      });
    }
    entry.name = entry.name || refs.name;
    entry.lastAt = later(entry.lastAt, record.adoptedAt);
    out.set(id, entry);
  }

  const rows = [...out.values()].map((entry) => ({
    ...entry,
    name: entry.name || names[entry.id] || null,
    messages: entry.messages.slice().sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
  }));
  return rows.sort((a, b) => {
    if (a.kind === 'passport') return -1;
    if (b.kind === 'passport') return 1;
    return String(b.lastAt || '').localeCompare(String(a.lastAt || '')) || a.id.localeCompare(b.id);
  });
}

/** Contracts matching every word of `query` (name, id, kind, message titles). */
export function filterContracts (entries: ContractEntry[], query: string): ContractEntry[] {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return entries;
  return entries.filter((e) => {
    const hay = [e.name, e.id, e.kind, e.role, ...e.messages.map((m) => m.title)].join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

type FetchLike = (url: string, init?: any) => Promise<{ ok: boolean; json: () => Promise<any> }>;

/**
 * The name a Hub tracks for an application contract (`GET <hub>/contracts/:id`),
 * or null. A name is a label only: nothing is decided by it.
 */
export async function fetchContractName (hubBase: string, contractId: string, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<string | null> {
  const id = idOf(contractId);
  const base = String(hubBase || '').replace(/\/+$/, '');
  if (!id || !/^https?:\/\//.test(base)) return null;
  try {
    const response = await fetchImpl(`${base}/contracts/${id}`, { headers: { Accept: 'application/json' }, redirect: 'error' });
    if (!response.ok) return null;
    const body = await response.json();
    const app = body && body.application;
    return str(app && app.tracked && app.tracked.name) || str(body && body.name) || str(body && body.contract && body.contract.name);
  } catch {
    return null;
  }
}
