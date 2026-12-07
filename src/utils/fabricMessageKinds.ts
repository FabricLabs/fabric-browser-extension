'use strict';

/**
 * What a verified `fabric:` frame is, for Import Message: the kinds Passport
 * knows how to show, and what each one names.
 *
 * - GoonCitizen group shares (`functions/groupShareMessage.js` there):
 *   `GroupOffer` (CONTRACT_MESSAGE `GroupShare`), `GroupPublish`
 *   (CONTRACT_PUBLISH of a `GoonCitizenGroup` definition), the
 *   `FederationContractInvite` join invite for a private group (shape from
 *   `@fabric/http/functions/federationContractInvite`), and `MissionBroadcast`.
 * - Multi-sig wallets: `@fabric/core` `Federation` member messages, above all
 *   the `FederationInvite`, checked with `Federation.verifyInvite` against the
 *   frame author.
 * - `ChatMessage` text, as Create Message makes it.
 *
 * Bodies are read with `Message.tryParseLegacyBody`, so typed-field frames
 * (GoonCitizen) and JSON bodies (Passport federations) both work.
 */

import { xOnlyPubkey } from './fabricPasteMessage';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('./loadFabricPassport');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const fcore = require('./loadFabricFederation');

export type FabricMessageKind =
  | 'Text'
  | 'GroupOffer'
  | 'GroupPublish'
  | 'GroupInvite'
  | 'MissionBroadcast'
  | 'FederationInvite'
  | 'FederationMessage'
  | 'Nickname'
  | 'Generic';

export interface KindRow {
  label: string;
  value: string;
  mono?: boolean;
}

export interface FederationInviteInfo {
  federationId: string;
  name: string | null;
  threshold: number;
  validators: string[];
  network: string | null;
  vaultAddress: string | null;
  publisher: string;
}

export interface ClassifiedFabricMessage {
  kind: FabricMessageKind;
  /** What it is, for people: "Group invitation". */
  label: string;
  /** The one line that names it: group name, federation name, first words. */
  title: string;
  /** Wire type (`CONTRACT_MESSAGE`, …) and application type (`GroupShare`, …). */
  wireType: string | null;
  appType: string | null;
  rows: KindRow[];
  /** Problems that should stop someone acting on it. */
  warnings: string[];
  /** Epoch ms, when the message says when it stops being good. */
  expiresAt: number | null;
  expired: boolean;
  /** Pubkeys (x-only) the message is addressed to or asks to sign, for "this is for you". */
  invitees: string[];
  federation: FederationInviteInfo | null;
  body: any;
}

const KIND_LABELS: Record<FabricMessageKind, string> = {
  Text: 'Text message',
  GroupOffer: 'Group invitation',
  GroupPublish: 'Group',
  GroupInvite: 'Group join invitation',
  MissionBroadcast: 'Mission offer',
  FederationInvite: 'Multi-sig wallet invitation',
  FederationMessage: 'Multi-sig wallet message',
  Nickname: 'Nickname',
  Generic: 'Fabric message'
};

export function kindLabel (kind: FabricMessageKind): string {
  return KIND_LABELS[kind] || KIND_LABELS.Generic;
}

function str (v: unknown, max = 200): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

function epochMs (v: unknown): number | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  const n = Date.parse(String(v));
  return Number.isFinite(n) ? n : null;
}

function iso (ms: number | null): string {
  return ms == null ? '—' : new Date(ms).toISOString();
}

function policyText (p: any): string | null {
  if (!p || typeof p !== 'object' || !Array.isArray(p.validators) || !Number.isInteger(p.threshold)) return null;
  return `${p.threshold} of ${p.validators.length} signers`;
}

function readBody (buffer: Buffer): any {
  if (core.Message && typeof core.Message.tryParseLegacyBody === 'function') {
    try {
      const message = core.Message.fromBuffer(Buffer.from(buffer));
      const parsed = core.Message.tryParseLegacyBody(message);
      if (parsed && parsed.ok && parsed.value && typeof parsed.value === 'object') return parsed.value;
    } catch (_) { /* fall back to JSON */ }
  }
  try {
    return JSON.parse(Buffer.from(buffer).subarray(208).toString('utf8'));
  } catch (_) {
    return null;
  }
}

function isGroupDefinition (o: any): boolean {
  return !!(o && o.name === 'GoonCitizenGroup' && o.groupId && o.proposedPolicy);
}

/**
 * Classify one frame. `author` is the verified author (x-only) or null; the
 * caller has already checked the signature.
 */
export function classifyFabricFrame (
  buffer: Buffer,
  author: string | null,
  options: { now?: number } = {}
): ClassifiedFabricMessage {
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const opcode = buffer.length >= 76 ? buffer.readUInt32BE(72) : 0;
  const wireType: string | null = core.Message ? (core.Message.canonicalTypeName(opcode) || null) : null;
  const body = readBody(buffer);
  const appType = body && typeof body === 'object' && typeof body.type === 'string' ? body.type : null;
  const object = body && typeof body === 'object' && body.object && typeof body.object === 'object' ? body.object : body;

  const out: ClassifiedFabricMessage = {
    kind: 'Generic',
    label: KIND_LABELS.Generic,
    title: wireType || 'Fabric message',
    wireType,
    appType,
    rows: [],
    warnings: [],
    expiresAt: null,
    expired: false,
    invitees: [],
    federation: null,
    body
  };
  const set = (kind: FabricMessageKind, title: string | null) => {
    out.kind = kind;
    out.label = KIND_LABELS[kind];
    out.title = title || KIND_LABELS[kind];
  };
  const expires = (v: unknown) => {
    out.expiresAt = epochMs(v);
    out.expired = out.expiresAt != null && out.expiresAt <= now;
    if (out.expired) out.warnings.push(`This invitation expired ${iso(out.expiresAt)}.`);
  };
  const row = (label: string, value: unknown, mono = false) => {
    const v = str(value, 2000);
    if (v) out.rows.push({ label, value: v, mono });
  };
  const fromAuthorCheck = (claimed: unknown, what: string) => {
    const c = claimed ? xOnlyPubkey(String(claimed)) : null;
    if (c && author && c !== author) out.warnings.push(`It names ${what} ${c.slice(0, 12)}…, but was signed by someone else.`);
  };

  // Core nickname (`P2P_PEER_ALIAS`): raw UTF-8, bound to its signer by peers that receive it.
  if (wireType === 'P2P_PEER_ALIAS') {
    const name = buffer.length > 208 ? buffer.subarray(208).toString('utf8').trim() : '';
    set('Nickname', name ? name.slice(0, 64) : null);
    row('Nickname', name);
    row('Belongs to', author, true);
    if (!author) out.warnings.push('An unsigned nickname belongs to no one.');
    if (name.length > 64) out.warnings.push('Peers keep only the first 64 characters of a nickname.');
    return out;
  }

  if (!body || typeof body !== 'object') return out;

  // GoonCitizen group genesis.
  if (isGroupDefinition(body) || (wireType === 'CONTRACT_PUBLISH' && isGroupDefinition(object))) {
    const def = isGroupDefinition(body) ? body : object;
    const meta = def.meta || {};
    set('GroupPublish', str(meta.name) || str(def.groupId));
    row('Group', meta.name);
    row('Visibility', meta.visibility);
    row('Signers', policyText(def.proposedPolicy));
    row('Group id', def.groupId, true);
    return out;
  }

  // GoonCitizen mission offer.
  const missionInner = object && object.kind === 'MissionBroadcast' && object.object ? object.object : object;
  if (appType === 'MissionBroadcast' || (object && object.kind === 'MissionBroadcast') ||
      (missionInner && (missionInner['@type'] === 'MissionBroadcast' || missionInner.type === 'MissionBroadcast'))) {
    const mission = (missionInner && missionInner.mission) || missionInner || {};
    set('MissionBroadcast', str(mission.title) || str(missionInner && missionInner.missionId));
    row('Mission', mission.title);
    row('Description', mission.description);
    row('Group id', (missionInner && missionInner.groupId) || mission.groupId, true);
    row('Mission id', (missionInner && missionInner.missionId) || mission.id, true);
    expires((missionInner && missionInner.expiresAt) || mission.expiresAt);
    return out;
  }

  // GoonCitizen group offer (public groups: apply; private: ask for a join invite).
  if (object && object.kind === 'GroupOffer') {
    const meta = object.meta || (object.definition && object.definition.meta) || {};
    set('GroupOffer', str(meta.name) || str(object.groupId));
    row('Group', meta.name);
    row('Visibility', meta.visibility);
    row('Signers', policyText(object.definition && object.definition.proposedPolicy));
    row('Note', object.note);
    row('Offered by', object.offeredBy, true);
    row('Offered', object.offeredAt);
    row('Expires', object.expiresAt);
    row('Group id', object.groupId, true);
    row('Contract', object.contractId || body.contract, true);
    if (!isGroupDefinition(object.definition)) out.warnings.push('The offer carries no group definition.');
    fromAuthorCheck(object.offeredBy, 'its sender as');
    expires(object.expiresAt);
    return out;
  }

  // Private-group join invite (FederationContractInvite, shared by Hub and GoonCitizen).
  const inviteDoc = [object, body].find((o) => o && o.type === 'FederationContractInvite' && typeof o.inviteId === 'string');
  if (inviteDoc) {
    set('GroupInvite', str(inviteDoc.groupName) || str(inviteDoc.groupId) || str(inviteDoc.contractId));
    row('Group', inviteDoc.groupName);
    row('Role', inviteDoc.role);
    row('Signers', policyText(inviteDoc.proposedPolicy));
    row('Terms', inviteDoc.termsSummary);
    row('Note', inviteDoc.note);
    row('For', inviteDoc.inviteePubkey, true);
    row('Invited', inviteDoc.invitedAt ? iso(epochMs(inviteDoc.invitedAt)) : null);
    row('Expires', inviteDoc.expiresAt ? iso(epochMs(inviteDoc.expiresAt)) : null);
    row('Invite id', inviteDoc.inviteId, true);
    row('Group id', inviteDoc.groupId, true);
    row('Contract', inviteDoc.contractId, true);
    const invitee = inviteDoc.inviteePubkey ? xOnlyPubkey(String(inviteDoc.inviteePubkey)) : null;
    if (invitee) out.invitees.push(invitee);
    expires(inviteDoc.expiresAt);
    return out;
  }

  // Multi-sig wallet (named federation) messages.
  const F = fcore && fcore.Federation;
  const T = F && F.MESSAGE_TYPES ? F.MESSAGE_TYPES : null;
  if (T && appType && Object.values(T).includes(appType)) {
    if (appType === T.invite) {
      let descriptor: any = null;
      try {
        if (!author) throw new Error('the invite is not signed');
        descriptor = F.verifyInvite(body, author);
      } catch (err: unknown) {
        out.warnings.push(`Not a valid invitation: ${err instanceof Error ? err.message : String(err)}.`);
      }
      // Show what it claims even when it does not verify; the warning says why.
      let d: any = descriptor;
      if (!d) {
        try { d = F.canonicalDescriptor(body.descriptor); } catch (_) { d = null; }
      }
      const validators: string[] = d && Array.isArray(d.validators) ? d.validators.map((v: string) => String(v).toLowerCase()) : [];
      let vaultAddress: string | null = null;
      if (descriptor) {
        try { vaultAddress = F.vaultForDescriptor(descriptor).address; } catch (_) { vaultAddress = null; }
      }
      const name = str(body.name, 120);
      set('FederationInvite', name || `${d ? d.threshold : '?'}-of-${validators.length} wallet`);
      out.federation = {
        federationId: String(body.federationId || ''),
        name,
        threshold: d ? Number(d.threshold) : 0,
        validators,
        network: d && d.network ? String(d.network) : null,
        vaultAddress,
        publisher: d && d.publisher ? String(d.publisher) : ''
      };
      row('Wallet', name);
      row('Signatures', d ? `${d.threshold} of ${validators.length} members` : null);
      row('Network', d && d.network);
      row('Vault address', vaultAddress, true);
      const members = Array.isArray(body.members) ? body.members : [];
      validators.forEach((v, i) => {
        const hint = members.find((m: any) => m && String(m.pubkey || '').toLowerCase() === v) || {};
        row(`Member ${i + 1}`, `${v}${hint.alias ? ` (${String(hint.alias).slice(0, 80)})` : ''}`, true);
      });
      row('Wallet id', body.federationId, true);
      out.invitees.push(...validators.map((v) => xOnlyPubkey(v)).filter((v): v is string => !!v));
      return out;
    }
    set('FederationMessage', appType);
    row('Message', appType);
    row('Wallet id', body.federationId, true);
    if (typeof body.accept === 'boolean') row('Answer', body.accept ? 'Accepted' : 'Declined');
    row('Request', body.requestId, true);
    row('Transaction', body.txid, true);
    return out;
  }

  // Text, as Create Message makes it.
  const content = object && typeof object.content === 'string' ? object.content : (typeof body.content === 'string' ? body.content : null);
  if (content != null) {
    const firstLine = content.split('\n')[0].trim();
    set('Text', firstLine.length > 60 ? `${firstLine.slice(0, 57)}…` : (firstLine || 'Text message'));
    return out;
  }

  if (appType) out.title = appType;
  return out;
}
